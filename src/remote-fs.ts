/**
 * The subset of `node:fs/promises` that `@deepseek-ai/dsh-util-file-operations` calls, implemented against one
 * Platinum sandbox: metadata and directory changes run as GNU coreutils commands through `exec`, contents move
 * through the sandbox file API. Failures carry Node-style errno `code`s so the shared operations classify them as
 * they classify local failures.
 *
 * One instance serves one file operation. To save round trips it defers a few commands whose failure the shared
 * operations report the same way as the failure of the call that follows them: a recursive `mkdir`, the final
 * `chmod` of a staged file, and the best-effort removal of a staging directory. The next command runs them first in
 * the same `exec`; {@link RemoteFs.settle} runs whatever is still deferred.
 * @module dsh-platinum/remote-fs
 */

import { posix } from 'node:path'
import type { SandboxLike } from './sandbox-api.ts'
import {
  STAT_FORMAT, errnoError, errnoOf, fromBase64, parseStatLine, q, runScript, splitNul, toStats,
  type RawStat, type RemoteStats,
} from './remote.ts'

/** Bytes fetched per ranged read when a reader asks for less. */
const READ_WINDOW_BYTES = 4 * 1024 * 1024

interface Deferred {
  readonly command: string
  /** Whether a failure stops the commands after it. */
  readonly required: boolean
}

/**
 * Map a sandbox file API failure to an errno error when its status or message names one.
 * @param error - the rejection.
 * @param syscall - the operation, for the message.
 * @param path - the path.
 * @returns an errno error, or the original rejection.
 */
export function apiErrno(error: unknown, syscall: string, path: string): unknown {
  const status = (error as { status?: unknown } | null)?.status
  const code = (error as { code?: unknown } | null)?.code
  const message = error instanceof Error ? error.message : String(error)
  if (code === 'path_not_found') return errnoError('ENOENT', syscall, path, message)
  if (code === 'not_a_file' || /is a directory/iu.test(message)) return errnoError('EISDIR', syscall, path, message)
  if (typeof status === 'number' && status >= 400 && status < 500) {
    const errno = errnoOf(message)
    if (errno !== 'EIO') return errnoError(errno, syscall, path, message)
  }
  return error
}

/** A read-only file handle: sequential or positioned reads through ranged requests. */
class ReadHandle {
  private window: { offset: number; data: Uint8Array; eof: boolean } | undefined
  private position = 0

  constructor(private readonly fs: RemoteFs, private readonly path: string) {}

  stat(opts?: { bigint?: boolean }): Promise<RemoteStats<number> | RemoteStats<bigint>> {
    return this.fs.stat(this.path, opts)
  }

  async read(buffer: Uint8Array, offset: number, length: number, position: number | null): Promise<{ bytesRead: number; buffer: Uint8Array }> {
    const at = position ?? this.position
    if (length <= 0) return { bytesRead: 0, buffer }
    let window = this.window
    if (window === undefined || at < window.offset || at >= window.offset + window.data.length) {
      if (window !== undefined && window.eof && at >= window.offset + window.data.length) return { bytesRead: 0, buffer }
      const fetched = await this.fs.readRange(this.path, at, Math.max(length, READ_WINDOW_BYTES))
      window = { offset: at, data: fetched.data, eof: fetched.eof }
      this.window = window
    }
    const start = at - window.offset
    const count = Math.max(0, Math.min(length, window.data.length - start))
    buffer.set(window.data.subarray(start, start + count), offset)
    if (position === null) this.position = at + count
    return { bytesRead: count, buffer }
  }

  async close(): Promise<void> {}
}

/** A write handle for a staged file: the content goes up when it closes; its final mode is deferred. */
class WriteHandle {
  private content: string | Uint8Array = new Uint8Array()
  private mode: number

  constructor(private readonly fs: RemoteFs, private readonly path: string, mode: number | undefined) {
    this.mode = mode ?? 0o666
  }

  async chmod(mode: number): Promise<void> {
    this.mode = mode
  }

  async writeFile(content: string | Uint8Array): Promise<void> {
    this.content = content
  }

  async sync(): Promise<void> {}

  async close(): Promise<void> {
    await this.fs.upload(this.path, this.content)
    this.fs.defer(`chmod ${(this.mode & 0o7777).toString(8)} -- ${q(this.path)}`, true)
  }
}

/** `node:fs/promises` subset over one sandbox, for one file operation. */
export class RemoteFs {
  private deferred: Deferred[] = []
  private lastMkdir: { path: string; mode: number | undefined } | undefined

  constructor(private readonly sandbox: SandboxLike, private readonly signal?: AbortSignal) {
    // The shared operations call some of these detached, as `(hooks.x ?? fs.link)(...)`.
    for (const name of ['stat', 'lstat', 'realpath', 'readFile', 'open', 'mkdir', 'chmod', 'rename', 'link', 'rm', 'readdir'] as const) {
      const method = this[name] as (...args: never[]) => unknown
      Object.defineProperty(this, name, { value: method.bind(this) })
    }
  }

  /**
   * Queue a command for the next `exec`.
   * @param command - the command.
   * @param required - whether its failure stops the commands after it.
   */
  defer(command: string, required: boolean): void {
    this.deferred.push({ command, required })
  }

  /** Run commands that are still deferred. */
  async settle(): Promise<void> {
    if (this.deferred.length > 0) await this.command('settle', '', ':')
  }

  private takeDeferred(): string {
    const lines = this.deferred.map(({ command, required }) => required ? `${command} || exit $?` : `${command} 2>/dev/null || true`)
    this.deferred = []
    return lines.length === 0 ? '' : `${lines.join('\n')}\n`
  }

  private async command(syscall: string, path: string, script: string): Promise<string> {
    const result = await runScript(this.sandbox, `${this.takeDeferred()}${script}`, this.signal)
    if (result.exitCode !== 0) throw errnoError(errnoOf(result.stderr), syscall, path, result.stderr)
    return result.stdout
  }

  private async rawStat(path: string, follow: boolean): Promise<RawStat> {
    const out = await this.command(follow ? 'stat' : 'lstat', path, `stat ${follow ? '-L ' : ''}-c ${q(STAT_FORMAT)} -- ${q(path)}`)
    return parseStatLine(out)
  }

  async stat(path: string, opts?: { bigint?: boolean }): Promise<RemoteStats<number> | RemoteStats<bigint>> {
    return toStats(await this.rawStat(path, true), opts?.bigint === true)
  }

  async lstat(path: string, opts?: { bigint?: boolean }): Promise<RemoteStats<number> | RemoteStats<bigint>> {
    return toStats(await this.rawStat(path, false), opts?.bigint === true)
  }

  async realpath(path: string): Promise<string> {
    const out = await this.command('realpath', path, `set -o pipefail\nrealpath -ez -- ${q(path)} | base64 -w0`)
    const [real] = splitNul(fromBase64(out))
    if (real === undefined || real.length === 0) throw errnoError('ENOENT', 'realpath', path, 'empty realpath')
    return real
  }

  async readFile(path: string): Promise<Uint8Array> {
    await this.settle()
    try {
      return Buffer.from(await this.sandbox.files.read(path, this.signal === undefined ? {} : { signal: this.signal }))
    } catch (error) {
      throw apiErrno(error, 'open', path)
    }
  }

  /**
   * Read one byte window.
   * @param path - the file.
   * @param offset - first byte.
   * @param length - largest byte count; 0 returns nothing without a request.
   * @returns the bytes and whether the window reached the end of the file.
   */
  async readRange(path: string, offset: number, length: number): Promise<{ data: Uint8Array; eof: boolean }> {
    if (length <= 0) return { data: new Uint8Array(), eof: false }
    await this.settle()
    try {
      const result = await this.sandbox.files.readRange(path, { offset, length, ...this.signal === undefined ? {} : { signal: this.signal } })
      return { data: result.data, eof: result.eof }
    } catch (error) {
      throw apiErrno(error, 'read', path)
    }
  }

  /**
   * Write a whole file through the file API.
   * @param path - the file; missing parent directories are created.
   * @param content - text (UTF-8) or bytes.
   */
  async upload(path: string, content: string | Uint8Array): Promise<void> {
    await this.settle()
    try {
      await this.sandbox.files.write(path, content, this.signal === undefined ? {} : { signal: this.signal })
    } catch (error) {
      throw apiErrno(error, 'write', path)
    }
  }

  async open(path: string, flags: string, mode?: number): Promise<ReadHandle | WriteHandle> {
    if (flags === 'r') return new ReadHandle(this, path)
    // The shared operations open only staged files with `wx`, inside a staging directory they just created with a
    // non-recursive mkdir, so the exclusive-create check is already made by that mkdir.
    if (flags === 'wx') return new WriteHandle(this, path, mode)
    throw new Error(`dsh-platinum: unsupported open flags ${JSON.stringify(flags)}`)
  }

  async mkdir(path: string, opts?: { recursive?: boolean; mode?: number }): Promise<undefined> {
    if (opts?.recursive === true) {
      this.defer(`mkdir -p -- ${q(path)}`, true)
      return undefined
    }
    const mode = opts?.mode === undefined ? '' : `-m ${(opts.mode & 0o7777).toString(8)} `
    await this.command('mkdir', path, `mkdir ${mode}-- ${q(path)}`)
    this.lastMkdir = { path, mode: opts?.mode }
    return undefined
  }

  async chmod(path: string, mode: number): Promise<void> {
    // `mkdir -m` already set exactly this mode.
    if (this.lastMkdir?.path === path && this.lastMkdir.mode === mode) return
    await this.command('chmod', path, `chmod ${(mode & 0o7777).toString(8)} -- ${q(path)}`)
  }

  async rename(from: string, to: string): Promise<void> {
    await this.command('rename', to, `mv -fT -- ${q(from)} ${q(to)}`)
  }

  async link(existing: string, created: string): Promise<void> {
    await this.command('link', created, `ln -T -- ${q(existing)} ${q(created)}`)
  }

  async rm(path: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void> {
    if (opts?.recursive === true && opts.force === true && posix.basename(path).endsWith('.tmpdir')) {
      // Staging directory cleanup: best effort, run with the next command.
      this.defer(`rm -rf -- ${q(path)}`, false)
      return
    }
    const flags = `${opts?.recursive === true ? 'r' : ''}${opts?.force === true ? 'f' : ''}`
    await this.command('rm', path, `rm ${flags.length > 0 ? `-${flags} ` : ''}-- ${q(path)}`)
  }

  async readdir(path: string): Promise<string[]> {
    const out = await this.command('scandir', path, `set -o pipefail\ncd -- ${q(path)} && find . -mindepth 1 -maxdepth 1 -printf '%P\\0' | base64 -w0`)
    return splitNul(fromBase64(out))
  }
}
