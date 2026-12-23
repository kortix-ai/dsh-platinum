/**
 * Live checks of the providers against a real Platinum API, outside the harness. Runs only when PLATINUM_API_KEY is
 * set; creates one sandbox and checks through the API that it is gone after the composition shuts down.
 *
 *   PLATINUM_API_KEY=... PLATINUM_BASE_URL=https://api.platinum.dev npm run test:live
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Platinum } from '@platinum-dev/sdk'
import { PlatinumSandbox } from '../../src/service.ts'
import { PlatinumFileSystem } from '../../src/fs.ts'
import { PlatinumShellExecutor } from '../../src/shell.ts'

const live = process.env.PLATINUM_API_KEY !== undefined && process.env.PLATINUM_API_KEY !== ''

describe.skipIf(!live)('Platinum sandbox (live)', () => {
  const ctx = new Context()
  const fibers: Array<{ dispose(): unknown }> = []
  const timings: Record<string, number> = {}

  beforeAll(async () => {
    fibers.push(await ctx.plugin(PlatinumSandbox, { ttlSeconds: 900 } as never))
    fibers.push(await ctx.plugin(PlatinumFileSystem, {} as never))
    fibers.push(await ctx.plugin(PlatinumShellExecutor, {} as never))
    const started = Date.now()
    await ctx.platinum.ready()
    timings.create = Date.now() - started
  }, 180_000)

  afterAll(async () => {
    const id = ctx.platinum?.sandboxId
    for (const fiber of fibers.reverse()) await fiber.dispose()
    if (id !== undefined) {
      const client = new Platinum({ apiUrl: process.env.PLATINUM_BASE_URL, token: process.env.PLATINUM_API_KEY })
      let state: string
      try {
        state = (await client.sandboxes.get(id)).state
      } catch (error) {
        state = (error as { status?: number }).status === 404 ? 'not found' : `error ${String(error)}`
      }
      console.log(`sandbox ${id} after shutdown: ${state}`)
      expect(['deleted', 'not found']).toContain(state)
    }
    console.log('timings (ms):', JSON.stringify(timings))
  }, 120_000)

  it('runs commands in the guest', async () => {
    const started = Date.now()
    const result = await (await ctx.shell.execute(ctx.shell.resolve({ command: 'uname -a; pwd; id -un' }))).result()
    timings.uname = Date.now() - started
    expect(result.exitCode).toBe(0)
    expect(result.stdout.text).toMatch(/^Linux /u)
    expect(result.stdout.text).toContain('/workspace\nroot\n')
  })

  it('writes, reads and edits a file that the shell then sees', async () => {
    const target = await ctx.fs.resolve('live/check.txt')
    let started = Date.now()
    await ctx.fs.writeText(target, 'written by the live test\n', { kind: 'createIfAbsent' })
    timings.write = Date.now() - started
    started = Date.now()
    expect(await ctx.fs.readText(target)).toBe('written by the live test\n')
    timings.read = Date.now() - started
    started = Date.now()
    await ctx.fs.editText(target, { oldString: 'live', newString: 'LIVE', replaceAll: false })
    timings.edit = Date.now() - started
    const shown = await (await ctx.shell.execute(ctx.shell.resolve({ command: 'cat live/check.txt' }))).result()
    expect(shown.stdout.text).toBe('written by the LIVE test\n')
  })

  it('streams output while a long command runs', async () => {
    const started = Date.now()
    const execution = await ctx.shell.execute(ctx.shell.resolve({ command: 'for i in 1 2 3 4 5; do echo "tick $i"; sleep 1; done', onExpiry: 'none' }))
    let firstOutput: number | undefined
    while (execution.status === 'running') {
      if (firstOutput === undefined && execution.observed.stdout.readFrom(0).text.length > 0) firstOutput = Date.now() - started
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const result = await execution.result()
    timings.streamFirstOutput = firstOutput ?? -1
    timings.streamTotal = Date.now() - started
    expect(result.stdout.text).toBe('tick 1\ntick 2\ntick 3\ntick 4\ntick 5\n')
    expect(firstOutput).toBeLessThan(timings.streamTotal - 3000)
  }, 60_000)

  it('reports a nonzero exit and a timeout kill', async () => {
    const failed = await (await ctx.shell.execute(ctx.shell.resolve({ command: 'echo nope >&2; exit 7' }))).result()
    expect(failed).toMatchObject({ exitCode: 7, timedOut: false })
    expect(failed.stderr.text).toBe('nope\n')
    const started = Date.now()
    const slow = await (await ctx.shell.execute(ctx.shell.resolve({ command: 'sleep 30', timeoutMs: 1500 }))).result()
    timings.timeoutKill = Date.now() - started
    expect(slow).toMatchObject({ timedOut: true, exitCode: null, signal: 'SIGKILL' })
  }, 60_000)

  it('lists the workdir', async () => {
    const entries = await ctx.fs.listDir(await ctx.fs.resolve('.'))
    expect(entries.map(entry => entry.name)).toContain('live')
  })
})
