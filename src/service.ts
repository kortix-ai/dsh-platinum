/**
 * `ctx.platinum`: owns the one Platinum sandbox a composition's file and shell providers share. The sandbox is
 * created on first use, from the configured template, and deleted when the composition shuts down unless `keep` is
 * set or the composition attached to an existing sandbox with `sandboxId`.
 * @module dsh-platinum/service
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Platinum } from '@platinum-dev/sdk'
import type { SandboxLike } from './sandbox-api.ts'
import { q, runScript } from './remote.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    platinum: PlatinumSandbox
  }
}

/** Deployment settings. The API key is read only from the `PLATINUM_API_KEY` environment variable. */
export interface Config {
  /** API base URL. Absent: `PLATINUM_BASE_URL`, then `PLATINUM_API_URL`, then `https://api.platinum.dev`. */
  apiUrl?: string
  /** Template new sandboxes boot from. */
  template: string
  /** Region for new sandboxes; absent lets Platinum choose. */
  region?: string
  /** Hard lifetime of a new sandbox in seconds (60 to 86400); Platinum deletes it after this. 0 sets none. */
  ttlSeconds: number
  /** Keep the sandbox when the composition shuts down instead of deleting it. */
  keep: boolean
  /** Attach to this existing sandbox instead of creating one. It is never deleted by the plugin. */
  sandboxId?: string
  /** Absolute directory in the sandbox where commands start and relative paths resolve; created if missing. */
  workdir: string
  /** vCPUs of a new sandbox; absent uses the template's. */
  cpu?: number
  /** Memory of a new sandbox in MiB; absent uses the template's. */
  ramMb?: number
  /** Whether a new sandbox can reach the internet. */
  internet: boolean
  /** How long to wait for a new sandbox to reach `running`, in milliseconds. */
  createTimeoutMs: number
}

/** Fallback API URL when neither the config nor the environment names one. */
export const DEFAULT_API_URL = 'https://api.platinum.dev'

/** How long shutdown waits for the sandbox deletion request, in milliseconds. */
const DELETE_TIMEOUT_MS = 30_000

/**
 * Resolve once `promise` settles or reject when `signal` aborts, whichever happens first.
 * @param promise - the shared work.
 * @param signal - the caller's cancellation.
 * @returns the work's value.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => { reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', abort); resolve(value) },
      (error: unknown) => { signal.removeEventListener('abort', abort); reject(error) },
    )
  })
}

/** Factory for the sandbox; tests replace it. */
export type SandboxFactory = (config: Config, apiUrl: string, token: string) => Promise<{ sandbox: SandboxLike & { delete(): Promise<void> }; owned: boolean }>

const defaultFactory: SandboxFactory = async (config, apiUrl, token) => {
  const client = new Platinum({ apiUrl, token })
  if (config.sandboxId !== undefined) {
    const sandbox = await client.sandboxes.connect(config.sandboxId)
    const state = await sandbox.refresh()
    if (state.state !== 'running') {
      await sandbox.start()
      await sandbox.waitState('running', { timeoutMs: config.createTimeoutMs })
    }
    return { sandbox, owned: false }
  }
  const sandbox = await client.sandboxes.create({
    template: config.template,
    ...config.region === undefined ? {} : { region: config.region },
    ...config.ttlSeconds === 0 ? {} : { ttl_seconds: config.ttlSeconds },
    ...config.cpu === undefined ? {} : { cpu: config.cpu },
    ...config.ramMb === undefined ? {} : { ram_mb: config.ramMb },
    allowInternetAccess: config.internet,
    auto_stop_minutes: 0,
    metadata: { created_by: 'dsh-platinum' },
  }, { waitForRunning: true, waitTimeoutMs: config.createTimeoutMs })
  return { sandbox, owned: true }
}

/** The sandbox every Platinum-backed provider in this composition uses. */
export class PlatinumSandbox extends Service {
  static Config: z<Config> = z.object({
    apiUrl: z.string().description('Platinum API base URL. Default: PLATINUM_BASE_URL, PLATINUM_API_URL, then https://api.platinum.dev.'),
    template: z.string().default('pt-base').description('Template new sandboxes boot from.'),
    region: z.string().description('Region for new sandboxes.'),
    ttlSeconds: z.natural().max(86_400).default(3600).description('Hard lifetime of a new sandbox in seconds; 0 sets none.'),
    keep: z.boolean().default(false).description('Keep the sandbox at shutdown instead of deleting it.'),
    sandboxId: z.string().description('Attach to this existing sandbox instead of creating one.'),
    workdir: z.string().default('/workspace').description('Working directory in the sandbox.'),
    cpu: z.natural().description('vCPUs of a new sandbox.'),
    ramMb: z.natural().description('Memory of a new sandbox in MiB.'),
    internet: z.boolean().default(true).description('Whether a new sandbox can reach the internet.'),
    createTimeoutMs: z.natural().default(120_000).description('How long to wait for a new sandbox to start, in milliseconds.'),
  })

  /** Factory used for the next acquisition; replaced by tests. */
  static factory: SandboxFactory = defaultFactory

  readonly config: Config
  readonly apiUrl: string
  private readonly token: string
  private acquiring: Promise<{ sandbox: SandboxLike & { delete(): Promise<void> }; owned: boolean }> | undefined
  private disposed = false

  constructor(ctx: Context, config: Config) {
    super(ctx, 'platinum')
    const token = process.env.PLATINUM_API_KEY
    if (token === undefined || token.trim() === '') {
      throw new Error('dsh-platinum: PLATINUM_API_KEY is not set. Export it in the environment that starts dsh.')
    }
    if (!config.workdir.startsWith('/')) throw new Error('dsh-platinum: workdir must be an absolute path')
    if (config.ttlSeconds !== 0 && config.ttlSeconds < 60) throw new Error('dsh-platinum: ttlSeconds must be 0 or between 60 and 86400')
    this.config = config
    this.token = token.trim()
    this.apiUrl = (config.apiUrl ?? process.env.PLATINUM_BASE_URL ?? process.env.PLATINUM_API_URL ?? DEFAULT_API_URL).replace(/\/+$/u, '')
    ctx.effect(() => () => this.release(), 'dsh-platinum sandbox')
  }

  /** Working directory in the sandbox. */
  get workdir(): string {
    return this.config.workdir
  }

  /** Id of the sandbox once it exists. */
  sandboxId: string | undefined

  /**
   * The sandbox, created (or attached) on the first call. A failed acquisition is retried by the next call.
   * @param signal - stops this caller's wait; the shared creation continues for other callers.
   * @returns the running sandbox.
   */
  ready(signal?: AbortSignal): Promise<SandboxLike> {
    if (this.disposed) return Promise.reject(new Error('dsh-platinum: the sandbox service has shut down'))
    if (this.acquiring === undefined) {
      const acquiring = this.acquire()
      this.acquiring = acquiring
      acquiring.catch(() => { if (this.acquiring === acquiring) this.acquiring = undefined })
    }
    return untilAborted(this.acquiring.then(({ sandbox }) => sandbox), signal)
  }

  private async acquire(): Promise<{ sandbox: SandboxLike & { delete(): Promise<void> }; owned: boolean }> {
    const started = Date.now()
    const acquired = await PlatinumSandbox.factory(this.config, this.apiUrl, this.token)
    this.sandboxId = acquired.sandbox.id
    const made = await runScript(acquired.sandbox, `mkdir -p -- ${q(this.config.workdir)}`)
    if (made.exitCode !== 0) {
      if (acquired.owned) await acquired.sandbox.delete().catch(() => undefined)
      throw new Error(`dsh-platinum: cannot create workdir ${this.config.workdir}: ${made.stderr.trim()}`)
    }
    this.ctx.logger.info(`dsh-platinum: ${acquired.owned ? 'created' : 'attached to'} sandbox ${acquired.sandbox.id} in ${Date.now() - started} ms`)
    return acquired
  }

  private async release(): Promise<void> {
    this.disposed = true
    const acquiring = this.acquiring
    this.acquiring = undefined
    if (acquiring === undefined) return
    let acquired: Awaited<typeof acquiring>
    try {
      acquired = await acquiring
    } catch (_failedAcquisition) {
      // Nothing was created, or the failed acquisition already removed what it created.
      return
    }
    const { sandbox, owned } = acquired
    if (!owned || this.config.keep) {
      if (owned) this.ctx.logger.warn(`dsh-platinum: keeping sandbox ${sandbox.id} (keep: true); delete it when you are done`)
      return
    }
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        sandbox.delete(),
        new Promise((_resolve, reject) => { timer = setTimeout(() => { reject(new Error('timed out')) }, DELETE_TIMEOUT_MS) }),
      ])
      this.ctx.logger.info(`dsh-platinum: deleted sandbox ${sandbox.id}`)
    } catch (error) {
      this.ctx.logger.warn(`dsh-platinum: could not delete sandbox ${sandbox.id}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      clearTimeout(timer)
    }
  }
}

export default PlatinumSandbox
