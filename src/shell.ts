/**
 * `ctx.shell` backed by the Platinum sandbox: every command runs as `bash -c` in a Platinum managed process, and its
 * output streams back while it runs. Foreground waits, timeouts, kills and background jobs follow the
 * `ShellExecutor` contract of `@deepseek-ai/dsh-shell`.
 * @module dsh-platinum/shell
 */

import { constants } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ShellExecutor } from '@deepseek-ai/dsh-shell'
import type {
  CollectedOutput, ShellExecRequest, ShellExecSpec, ShellExecution, ShellProcessRead, ShellProgram, ShellRunResult,
} from '@deepseek-ai/dsh-shell'
import type { SubprocessOutputReader } from '@deepseek-ai/dsh-subprocess'
import type { ProcessEvent, ProcessLike, SandboxLike } from './sandbox-api.ts'
import { OutputBuffer } from './output.ts'
import type {} from './service.ts'

/** Provider settings. */
export interface Config {
  /** Default command deadline in milliseconds. */
  timeoutMs: number
  /** Largest deadline a request may ask for, in milliseconds. */
  maxTimeoutMs: number
  /** Bytes of stderr, and of stdout unless the request sets its own budget, kept per command (the tail). */
  maxOutputBytes: number
}

/** Terminal settings every command gets, as the local bash executor sets them. */
export const ENV_OVERRIDES = {
  NO_COLOR: '1',
  TERM: 'dumb',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
} as const

/** Bytes of stdin per request; the API accepts at most 1 MiB per call. */
const STDIN_CHUNK_BYTES = 512 * 1024

/** Extra time the sandbox-side deadline allows past the executor's own, as a backstop if this process goes away. */
const GUEST_DEADLINE_SLACK_MS = 15_000

/** How long composition teardown waits for killed commands to settle, in milliseconds. */
const TEARDOWN_WAIT_MS = 10_000

const SIGNAL_NAMES = new Map<number, NodeJS.Signals>(
  Object.entries(constants.signals).map(([name, number]) => [number, name as NodeJS.Signals]),
)

/**
 * Resolve the effective deadline of a request.
 * @param requested - the request's deadline, if any.
 * @param fallback - the configured default.
 * @param max - the configured cap.
 * @returns the deadline in milliseconds.
 */
export function clampTimeout(requested: number | undefined, fallback: number, max: number): number {
  if (requested === undefined) return Math.min(fallback, max)
  if (!Number.isFinite(requested) || requested <= 0) throw new Error(`dsh-platinum: timeoutMs must be a positive number, got ${requested}`)
  return Math.min(requested, max)
}

/** The argv a command runs as. Without stdin, stdin is `/dev/null`, as for the local bash executor. */
export function commandArgv(command: string, withStdin: boolean): string[] {
  return withStdin ? ['bash', '-c', command] : ['bash', '-c', 'exec bash -c "$1" </dev/null', 'bash', command]
}

function finalOutput(reader: SubprocessOutputReader): CollectedOutput {
  const read = reader.readFrom(0)
  return { text: read.text, truncated: read.lossy }
}

type ExitEvent = Extract<ProcessEvent, { type: 'exit' }>

/** One command's handle. */
class PlatinumExecution implements ShellExecution {
  status: ShellExecution['status'] = 'running'
  exitCode: number | null = null
  signal: NodeJS.Signals | null = null
  readonly done: Promise<void>
  readonly observed: ShellExecution['observed']
  private readonly out: OutputBuffer
  private readonly err: OutputBuffer
  private stdoutOffset = 0
  private stderrOffset = 0
  private failure: { error: unknown; note: string } | undefined
  private failureReported = false
  private resultPromise: Promise<ShellRunResult> | undefined
  private resolveDone!: () => void

  constructor(
    private readonly spec: ShellExecSpec,
    stdoutBytes: number,
    stderrBytes: number,
    private readonly classify: () => { timedOut: boolean; aborted: boolean },
    private readonly terminate: () => void,
  ) {
    this.out = new OutputBuffer(stdoutBytes)
    this.err = new OutputBuffer(stderrBytes)
    this.done = new Promise<void>((resolve) => { this.resolveDone = resolve })
    const stderr: SubprocessOutputReader = {
      readFrom: (fromByte) => {
        if (this.failure === undefined) return this.err.readFrom(fromByte)
        const note = Buffer.from(this.failure.note, 'utf8')
        return { text: note.subarray(Math.min(fromByte, note.length)).toString('utf8'), nextOffset: note.length, lossy: false }
      },
    }
    this.observed = { stdout: this.out, stderr }
  }

  /** Record output bytes. */
  append(event: Extract<ProcessEvent, { type: 'stdout' | 'stderr' }>): void {
    const buffer = event.type === 'stdout' ? this.out : this.err
    buffer.append(event.data, event.offset - event.data.length)
  }

  /** Settle from the process exit. */
  settle(exit: Pick<ExitEvent, 'exit_code' | 'signal'>, killedByUs: boolean): void {
    if (this.status === 'running') this.status = killedByUs || exit.signal !== undefined ? 'killed' : 'completed'
    if (exit.signal !== undefined) {
      this.exitCode = null
      this.signal = SIGNAL_NAMES.get(exit.signal) ?? null
    } else {
      this.exitCode = exit.exit_code
      this.signal = null
    }
    this.resolveDone()
  }

  /** Settle as a provider failure: no process outcome is known. */
  fail(error: unknown): void {
    this.status = 'killed'
    let detail = 'unprintable provider failure'
    try {
      detail = error instanceof Error ? error.message : String(error)
    } catch (_unprintable) {
      // Keep the fallback detail so `done` still settles.
    }
    this.failure = { error, note: `Platinum sandbox process failed before reporting an outcome: ${detail}` }
    this.resolveDone()
  }

  /** Settle without having started: the deadline expired during preparation. */
  expire(): void {
    this.status = 'killed'
    this.resolveDone()
  }

  readOutput(): ShellProcessRead {
    const out = this.out.readFrom(this.stdoutOffset)
    const err = this.err.readFrom(this.stderrOffset)
    this.stdoutOffset = out.nextOffset
    this.stderrOffset = err.nextOffset
    let errText = err.text
    if (this.failure !== undefined && !this.failureReported) {
      this.failureReported = true
      errText += `${errText.length > 0 && !errText.endsWith('\n') ? '\n' : ''}${this.failure.note}`
    }
    const separator = out.text.length > 0 && !out.text.endsWith('\n') ? '\n' : ''
    return {
      delta: out.text + (errText.length > 0 ? `${separator}[stderr]\n${errText}` : ''),
      lossy: out.lossy || err.lossy,
    }
  }

  kill(): boolean {
    if (this.status !== 'running') return false
    this.status = 'killed'
    this.terminate()
    return true
  }

  result(): Promise<ShellRunResult> {
    this.resultPromise ??= this.done.then(() => {
      if (this.failure !== undefined) throw this.failure.error
      return {
        exitCode: this.exitCode,
        signal: this.signal,
        ...this.classify(),
        timeoutMs: this.spec.timeoutMs,
        stdout: finalOutput(this.out),
        stderr: finalOutput(this.err),
      }
    })
    return this.resultPromise
  }
}

/** Bash in the Platinum sandbox. */
export class PlatinumShellExecutor extends ShellExecutor {
  static inject = ['platinum']

  static Config: z<Config> = z.object({
    timeoutMs: z.natural().default(120_000).description('Default command deadline in milliseconds.'),
    maxTimeoutMs: z.natural().default(600_000).description('Largest deadline a command may ask for, in milliseconds.'),
    maxOutputBytes: z.natural().default(64_000).description('Bytes of output kept per stream (the tail).'),
  })

  readonly config: Config
  private readonly running = new Set<PlatinumExecution>()

  constructor(ctx: Context, config: Config) {
    super(ctx)
    if (config.timeoutMs <= 0 || config.maxTimeoutMs <= 0 || config.maxOutputBytes <= 0) {
      throw new Error('dsh-platinum: timeoutMs, maxTimeoutMs and maxOutputBytes must be positive')
    }
    this.config = config
    ctx.effect(() => async () => {
      const live = [...this.running]
      for (const execution of live) execution.kill()
      let timer: NodeJS.Timeout | undefined
      await Promise.race([
        Promise.allSettled(live.map(execution => execution.done)),
        new Promise((resolve) => { timer = setTimeout(resolve, TEARDOWN_WAIT_MS) }),
      ])
      clearTimeout(timer)
    }, 'dsh-platinum shell')
  }

  override get program(): ShellProgram {
    return { dialect: 'bash', executable: 'bash' }
  }

  resolve(request: ShellExecRequest): ShellExecSpec {
    const timeoutMs = clampTimeout(request.timeoutMs, this.config.timeoutMs, this.config.maxTimeoutMs)
    const stdoutMaxBytes = request.stdoutMaxBytes ?? this.config.maxOutputBytes
    if (!Number.isFinite(stdoutMaxBytes) || stdoutMaxBytes <= 0) throw new Error('dsh-platinum: stdoutMaxBytes must be positive')
    return {
      command: request.command,
      workdir: request.workdir ?? this.ctx.platinum.workdir,
      timeoutMs,
      onExpiry: request.onExpiry ?? 'kill',
      stdoutMaxBytes,
      ...request.signal === undefined ? {} : { signal: request.signal },
      ...request.stdin === undefined ? {} : { stdin: request.stdin },
      ...request.env === undefined ? {} : { env: request.env },
      ...request.dshEnv === undefined ? {} : { dshEnv: request.dshEnv },
      // Inert: this executor does not confine file effects inside the sandbox.
      sandboxPolicy: request.sandboxPolicy,
    }
  }

  async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    // One fused cancellation: the executor's deadline (under `kill`) and the caller's signal. The first to fire is
    // the classification.
    let first: 'timeout' | 'abort' | undefined
    const fused = new AbortController()
    const fire = (cause: 'timeout' | 'abort'): void => {
      if (fused.signal.aborted) return
      first = cause
      fused.abort(cause === 'timeout' ? new Error(`command timed out after ${spec.timeoutMs} ms`) : spec.signal?.reason)
    }
    const timer = spec.onExpiry === 'kill' ? setTimeout(() => { fire('timeout') }, spec.timeoutMs) : undefined
    const onAbort = (): void => { fire('abort') }
    if (spec.signal?.aborted === true) fire('abort')
    else spec.signal?.addEventListener('abort', onAbort, { once: true })
    const disarm = (): void => {
      clearTimeout(timer)
      spec.signal?.removeEventListener('abort', onAbort)
    }
    const classify = () => ({ timedOut: first === 'timeout', aborted: first === 'abort' })

    let handle: ProcessLike | undefined
    let terminated = false
    const terminate = (): void => {
      terminated = true
      handle?.kill().catch((error: unknown) => {
        this.ctx.logger.warn(`dsh-platinum: kill failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    const execution = new PlatinumExecution(spec, spec.stdoutMaxBytes, this.config.maxOutputBytes, classify, terminate)

    let sandbox: SandboxLike
    try {
      sandbox = await this.ctx.platinum.ready(fused.signal)
      fused.signal.throwIfAborted()
    } catch (error) {
      if (first === 'timeout') {
        disarm()
        execution.expire()
        return execution
      }
      disarm()
      throw error
    }

    try {
      handle = await sandbox.process.start({
        cmd: commandArgv(spec.command, spec.stdin !== undefined),
        cwd: spec.workdir,
        env: { ...ENV_OVERRIDES, ...spec.env, ...spec.dshEnv },
        timeoutMs: spec.onExpiry === 'kill' ? spec.timeoutMs + GUEST_DEADLINE_SLACK_MS : 0,
        requestTimeoutMs: 30_000,
      })
    } catch (error) {
      disarm()
      execution.fail(error)
      return execution
    }

    this.running.add(execution)
    const started = handle
    if (fused.signal.aborted || execution.status === 'killed') terminate()
    fused.signal.addEventListener('abort', terminate, { once: true })
    void this.pump(started, execution, spec, () => terminated).finally(() => {
      disarm()
      fused.signal.removeEventListener('abort', terminate)
      this.running.delete(execution)
    })
    return execution
  }

  private async pump(handle: ProcessLike, execution: PlatinumExecution, spec: ShellExecSpec, killed: () => boolean): Promise<void> {
    if (spec.stdin !== undefined) void this.sendStdin(handle, spec.stdin)
    let exit: Pick<ExitEvent, 'exit_code' | 'signal' | 'timed_out'> | undefined
    let streamError: unknown
    try {
      for await (const event of handle.stream()) {
        if (event.type === 'stdout' || event.type === 'stderr') execution.append(event)
        else if (event.type === 'exit') {
          exit = event
          break
        } else if (event.type === 'end') break
      }
    } catch (error) {
      streamError = error
    }
    if (exit === undefined) {
      try {
        const record = await handle.wait()
        exit = { exit_code: record.exit_code, timed_out: record.timed_out, ...record.signal === undefined ? {} : { signal: record.signal } }
      } catch (error) {
        execution.fail(streamError ?? error)
        return
      }
    }
    execution.settle(exit, killed())
  }

  private async sendStdin(handle: ProcessLike, data: string): Promise<void> {
    const bytes = Buffer.from(data, 'utf8')
    try {
      if (bytes.length === 0) {
        await handle.stdin('', { close: true })
        return
      }
      for (let offset = 0; offset < bytes.length; offset += STDIN_CHUNK_BYTES) {
        const end = Math.min(bytes.length, offset + STDIN_CHUNK_BYTES)
        await handle.stdin(bytes.subarray(offset, end), { close: end === bytes.length })
      }
    } catch (error) {
      this.ctx.logger.warn(`dsh-platinum: writing stdin failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export default PlatinumShellExecutor
