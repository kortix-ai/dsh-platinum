import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ShellExecutor } from '@deepseek-ai/dsh-shell'
import { clampTimeout, commandArgv } from '../../src/shell.ts'
import { mount, type Mounted } from './mount.ts'

let m: Mounted
let shell: ShellExecutor

beforeEach(async () => {
  m = await mount({ shell: { maxOutputBytes: 1000 } })
  shell = m.ctx.shell
})
afterEach(async () => {
  await m.dispose()
})

const run = async (command: string, extra: Record<string, unknown> = {}) =>
  (await shell.execute(shell.resolve({ command, ...extra }))).result()

describe('resolve', () => {
  it('fills defaults from config and the sandbox workdir', () => {
    const spec = shell.resolve({ command: 'true' })
    expect(spec).toMatchObject({ workdir: m.workdir, timeoutMs: 120_000, onExpiry: 'kill', stdoutMaxBytes: 1000 })
    expect(shell.resolve({ command: 'true', timeoutMs: 10_000_000 }).timeoutMs).toBe(600_000)
    expect(shell.program).toEqual({ dialect: 'bash', executable: 'bash' })
    expect(shell.sandboxMode).toBeUndefined()
  })

  it('clamps and validates deadlines', () => {
    expect(clampTimeout(undefined, 5, 10)).toBe(5)
    expect(clampTimeout(50, 5, 10)).toBe(10)
    expect(() => clampTimeout(-1, 5, 10)).toThrow(/positive/)
  })

  it('closes stdin unless the request carries some', () => {
    expect(commandArgv('cat', false)).toEqual(['bash', '-c', 'exec bash -c "$1" </dev/null', 'bash', 'cat'])
    expect(commandArgv('cat', true)).toEqual(['bash', '-c', 'cat'])
  })
})

describe('execute', () => {
  it('runs in the workdir with split streams and the exit code', async () => {
    const result = await run('pwd; echo oops >&2; exit 3')
    expect(result).toMatchObject({ exitCode: 3, signal: null, timedOut: false, aborted: false })
    expect(result.stdout).toEqual({ text: `${m.workdir}\n`, truncated: false })
    expect(result.stderr).toEqual({ text: 'oops\n', truncated: false })
  })

  it('passes stdin, environment overrides and managed variables', async () => {
    const result = await run('cat; echo "$TERM $PAGER $EXTRA $DSH_FACT"', { stdin: 'from stdin\n', env: { EXTRA: 'x' }, dshEnv: { DSH_FACT: 'y' } })
    expect(result.stdout.text).toBe('from stdin\ndumb cat x y\n')
  })

  it('gives a command without stdin an empty stdin', async () => {
    expect((await run('cat; echo done')).stdout.text).toBe('done\n')
  })

  it('kills at the deadline and reports a timeout', async () => {
    const started = Date.now()
    const result = await run('echo start; sleep 20', { timeoutMs: 400 })
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(result).toMatchObject({ timedOut: true, aborted: false, exitCode: null, signal: 'SIGKILL' })
    expect(result.stdout.text).toBe('start\n')
  })

  it('kills when the caller aborts', async () => {
    const controller = new AbortController()
    const pending = run('sleep 20', { signal: controller.signal })
    await sleep(200)
    controller.abort()
    expect(await pending).toMatchObject({ aborted: true, timedOut: false, signal: 'SIGKILL' })
  })

  it('keeps the tail of long output and marks it truncated', async () => {
    const result = await run('seq 1 5000')
    expect(result.stdout.truncated).toBe(true)
    expect(result.stdout.text.length).toBeLessThanOrEqual(1000)
    expect(result.stdout.text.endsWith('4999\n5000\n')).toBe(true)
  })

  it('streams output to background readers before exit and stops on kill', async () => {
    const execution = await shell.execute(shell.resolve({ command: 'for i in 1 2 3 4 5 6 7 8 9 10; do echo tick $i; sleep 0.2; done', onExpiry: 'none' }))
    await sleep(700)
    const first = execution.readOutput()
    expect(first.delta).toContain('tick 1\n')
    expect(execution.status).toBe('running')
    expect(execution.observed.stdout.readFrom(0).text).toContain('tick 1')
    expect(execution.kill()).toBe(true)
    expect(execution.kill()).toBe(false)
    await execution.done
    expect(execution.status).toBe('killed')
    const second = execution.readOutput()
    expect(second.delta).not.toContain('tick 1\n')
  })

  it('settles a start failure as killed with the failure on stderr', async () => {
    const execution = await shell.execute(shell.resolve({ command: 'true', workdir: '/definitely/not/here' }))
    await execution.done
    expect(execution.status).toBe('killed')
    expect(execution.readOutput().delta).toContain('Platinum sandbox process failed')
    await expect(execution.result()).rejects.toThrow()
  })

  it('kills running commands when the composition shuts down', async () => {
    const execution = await shell.execute(shell.resolve({ command: 'sleep 30', onExpiry: 'none' }))
    const disposed = m.dispose()
    m.dispose = async () => {}
    await disposed
    expect(execution.status).toBe('killed')
  })
})
