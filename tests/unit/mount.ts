/** Mount the providers in a fresh cordis Context over a {@link LocalSandbox} rooted in a temporary directory. */

import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { PlatinumSandbox, type SandboxFactory } from '../../src/service.ts'
import { PlatinumFileSystem } from '../../src/fs.ts'
import { PlatinumShellExecutor } from '../../src/shell.ts'
import { PlatinumSpillStore } from '../../src/spill-store.ts'
import { LocalSandbox } from './local-sandbox.ts'

export interface Mounted {
  ctx: Context
  sandbox: LocalSandbox
  root: string
  workdir: string
  factoryCalls: number
  dispose(): Promise<void>
}

export async function mount(options: { service?: Record<string, unknown>; shell?: Record<string, unknown> } = {}): Promise<Mounted> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-platinum-')))
  const workdir = join(root, 'workspace')
  const sandbox = new LocalSandbox()
  const mounted: Mounted = {
    ctx: new Context(),
    sandbox,
    root,
    workdir,
    factoryCalls: 0,
    dispose: async () => {},
  }
  const previous = PlatinumSandbox.factory
  const factory: SandboxFactory = async (config) => {
    mounted.factoryCalls += 1
    return { sandbox, owned: config.sandboxId === undefined }
  }
  PlatinumSandbox.factory = factory
  process.env.PLATINUM_API_KEY ??= 'test-key-not-a-secret'
  const fibers = [
    await mounted.ctx.plugin(PlatinumSandbox, { workdir, ...options.service } as never),
    await mounted.ctx.plugin(PlatinumFileSystem, {} as never),
    await mounted.ctx.plugin(PlatinumShellExecutor, { ...options.shell } as never),
    await mounted.ctx.plugin(PlatinumSpillStore, { root: join(root, 'spill') } as never),
  ]
  mounted.dispose = async () => {
    for (const fiber of fibers.reverse()) await fiber.dispose()
    PlatinumSandbox.factory = previous
    await rm(root, { recursive: true, force: true })
  }
  return mounted
}
