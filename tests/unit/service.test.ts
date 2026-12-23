import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PlatinumSandbox, type SandboxFactory } from '../../src/service.ts'
import { LocalSandbox } from './local-sandbox.ts'

const original = PlatinumSandbox.factory
const savedKey = process.env.PLATINUM_API_KEY
afterEach(() => {
  PlatinumSandbox.factory = original
  if (savedKey === undefined) delete process.env.PLATINUM_API_KEY
  else process.env.PLATINUM_API_KEY = savedKey
})

function track(owned = true): { calls: Array<{ template: string; ttlSeconds: number; sandboxId?: string }>; sandbox: LocalSandbox; factory: SandboxFactory } {
  const sandbox = new LocalSandbox()
  const calls: Array<{ template: string; ttlSeconds: number; sandboxId?: string }> = []
  const factory: SandboxFactory = async (config) => {
    calls.push({ template: config.template, ttlSeconds: config.ttlSeconds, ...config.sandboxId === undefined ? {} : { sandboxId: config.sandboxId } })
    await new Promise(resolve => setTimeout(resolve, 20))
    return { sandbox, owned: owned && config.sandboxId === undefined }
  }
  return { calls, sandbox, factory }
}

describe('PlatinumSandbox', () => {
  it('refuses to load without PLATINUM_API_KEY', async () => {
    delete process.env.PLATINUM_API_KEY
    expect(() => new PlatinumSandbox(new Context(), { template: 'pt-base', ttlSeconds: 0, keep: false, workdir: '/w', internet: true, createTimeoutMs: 1 }))
      .toThrow(/PLATINUM_API_KEY is not set/)
    const ctx = new Context()
    let fiber: { dispose(): unknown } | undefined
    try {
      fiber = await ctx.plugin(PlatinumSandbox, { workdir: '/tmp' } as never)
    } catch (_loadFailure) {
      // Cordis may reject the load; either way no service is registered.
    }
    expect(ctx.get('platinum')).toBeUndefined()
    await fiber?.dispose()
  })

  it('validates ttl and workdir', async () => {
    process.env.PLATINUM_API_KEY = 'test-key-not-a-secret'
    expect(() => new PlatinumSandbox(new Context(), { template: 'pt-base', ttlSeconds: 30, keep: false, workdir: '/w', internet: true, createTimeoutMs: 1 })).toThrow(/ttlSeconds/)
    expect(() => new PlatinumSandbox(new Context(), { template: 'pt-base', ttlSeconds: 0, keep: false, workdir: 'w', internet: true, createTimeoutMs: 1 })).toThrow(/absolute/)
  })

  it('creates one sandbox lazily for concurrent callers, with the defaults, and deletes it at shutdown', async () => {
    process.env.PLATINUM_API_KEY = 'test-key-not-a-secret'
    const t = track()
    PlatinumSandbox.factory = t.factory
    const ctx = new Context()
    const fiber = await ctx.plugin(PlatinumSandbox, { workdir: '/tmp/dsh-platinum-test-workdir' } as never)
    expect(t.calls).toHaveLength(0)
    const [a, b] = await Promise.all([ctx.platinum.ready(), ctx.platinum.ready()])
    expect(a).toBe(b)
    expect(t.calls).toEqual([{ template: 'pt-base', ttlSeconds: 3600 }])
    expect(ctx.platinum.apiUrl).toMatch(/^https?:\/\//)
    await fiber.dispose()
    expect(t.sandbox.deleted).toBe(true)
    await expect(ctx.platinum?.ready() ?? Promise.reject(new Error('gone'))).rejects.toThrow()
  })

  it('keeps the sandbox with keep, and never deletes an attached one', async () => {
    process.env.PLATINUM_API_KEY = 'test-key-not-a-secret'
    for (const config of [{ keep: true }, { sandboxId: 'sbx_existing' }]) {
      const t = track()
      PlatinumSandbox.factory = t.factory
      const ctx = new Context()
      const fiber = await ctx.plugin(PlatinumSandbox, { workdir: '/tmp/dsh-platinum-test-workdir', ...config } as never)
      await ctx.platinum.ready()
      await fiber.dispose()
      expect(t.sandbox.deleted).toBe(false)
    }
  })

  it('does not create anything when nothing used it', async () => {
    process.env.PLATINUM_API_KEY = 'test-key-not-a-secret'
    const t = track()
    PlatinumSandbox.factory = t.factory
    const ctx = new Context()
    const fiber = await ctx.plugin(PlatinumSandbox, {} as never)
    await fiber.dispose()
    expect(t.calls).toHaveLength(0)
  })

  it('retries after a failed creation and lets one caller stop waiting', async () => {
    process.env.PLATINUM_API_KEY = 'test-key-not-a-secret'
    const sandbox = new LocalSandbox()
    let attempts = 0
    PlatinumSandbox.factory = async () => {
      attempts += 1
      if (attempts === 1) throw new Error('capacity')
      await new Promise(resolve => setTimeout(resolve, 50))
      return { sandbox, owned: true }
    }
    const ctx = new Context()
    const fiber = await ctx.plugin(PlatinumSandbox, { workdir: '/tmp/dsh-platinum-test-workdir' } as never)
    await expect(ctx.platinum.ready()).rejects.toThrow('capacity')
    const controller = new AbortController()
    const waiting = ctx.platinum.ready(controller.signal)
    controller.abort(new Error('stop'))
    await expect(waiting).rejects.toThrow('stop')
    expect(await ctx.platinum.ready()).toBe(sandbox)
    await fiber.dispose()
    expect(sandbox.deleted).toBe(true)
  })
})
