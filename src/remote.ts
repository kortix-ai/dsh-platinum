/**
 * Shell helpers for running small file commands in the sandbox: quoting, errno classification of GNU tool messages,
 * and parsing of `stat` / `find -printf` metadata into Node-style stats.
 * @module dsh-platinum/remote
 */

import type { SandboxLike } from './sandbox-api.ts'

/** Deadline of one administrative command in the sandbox, in milliseconds. */
export const COMMAND_TIMEOUT_MS = 60_000

/**
 * Quote one shell word for bash.
 * @param value - the literal word.
 * @returns the single-quoted word.
 */
export function q(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** strerror texts the GNU tools print, mapped to their errno names. Matching ignores case. */
const ERRNO_MESSAGES: ReadonlyArray<readonly [string, string]> = [
  ['no such file or directory', 'ENOENT'],
  ['not a directory', 'ENOTDIR'],
  ['permission denied', 'EACCES'],
  ['operation not permitted', 'EPERM'],
  ['file exists', 'EEXIST'],
  ['is a directory', 'EISDIR'],
  ['directory not empty', 'ENOTEMPTY'],
  ['too many levels of symbolic links', 'ELOOP'],
  ['no space left on device', 'ENOSPC'],
  ['read-only file system', 'EROFS'],
  ['invalid cross-device link', 'EXDEV'],
  ['file name too long', 'ENAMETOOLONG'],
  ['disk quota exceeded', 'EDQUOT'],
  ['cannot overwrite directory', 'EISDIR'],
]

/**
 * Classify a failure message by the strerror text it contains.
 * @param message - stderr or an API error message.
 * @returns the errno name, or `EIO` when no known text appears.
 */
export function errnoOf(message: string): string {
  const lower = message.toLowerCase()
  for (const [text, code] of ERRNO_MESSAGES) if (lower.includes(text)) return code
  return 'EIO'
}

/** A Node-style system error: `code` carries the errno name, as `node:fs` errors do. */
export interface ErrnoError extends Error {
  code: string
  syscall: string
  path: string
}

/**
 * Build a Node-style errno error.
 * @param code - errno name.
 * @param syscall - the operation, for the message.
 * @param path - the path the operation named.
 * @param detail - the tool's own message.
 * @returns the error.
 */
export function errnoError(code: string, syscall: string, path: string, detail: string): ErrnoError {
  const message = `${code}: ${detail.trim() || 'failed'}, ${syscall} '${path}'`
  return Object.assign(new Error(message), { code, syscall, path })
}

/** Output of one command. */
export interface CommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/**
 * Run a bash script in the sandbox. A nonzero exit is returned, not thrown; transport and API failures reject.
 * @param sandbox - the sandbox.
 * @param script - the bash script.
 * @param signal - cancels the request.
 * @returns stdout, stderr and the exit code.
 */
export async function runScript(sandbox: SandboxLike, script: string, signal?: AbortSignal): Promise<CommandResult> {
  const result = await sandbox.exec(['bash', '-c', script], { timeoutMs: COMMAND_TIMEOUT_MS, ...signal === undefined ? {} : { signal } })
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exit_code }
}

/** `stat -c` format producing the fields of {@link RawStat}. */
export const STAT_FORMAT = '%d %i %s %.9Y %.9Z %f'

/** Metadata fields one `stat` line carries. */
export interface RawStat {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  /** `st_mode`, type bits included. */
  readonly mode: bigint
}

/**
 * Parse `<seconds>.<fraction>` into integer nanoseconds.
 * @param text - the timestamp as `stat %.9Y` or `find %T@` prints it.
 * @returns nanoseconds since the epoch.
 */
export function parseTimestamp(text: string): bigint {
  const negative = text.startsWith('-')
  const [seconds = '0', fraction = ''] = (negative ? text.slice(1) : text).split('.')
  const ns = BigInt(seconds) * 1_000_000_000n + BigInt((fraction + '000000000').slice(0, 9))
  return negative ? -ns : ns
}

/**
 * Parse one line of {@link STAT_FORMAT} output.
 * @param line - `dev ino size mtime ctime rawmode-hex`.
 * @returns the parsed fields.
 */
export function parseStatLine(line: string): RawStat {
  const parts = line.trim().split(' ')
  if (parts.length !== 6) throw new Error(`dsh-platinum: unexpected stat output: ${JSON.stringify(line)}`)
  const [dev, ino, size, mtime, ctime, mode] = parts as [string, string, string, string, string, string]
  return {
    dev: BigInt(dev),
    ino: BigInt(ino),
    size: BigInt(size),
    mtimeNs: parseTimestamp(mtime),
    ctimeNs: parseTimestamp(ctime),
    mode: BigInt(`0x${mode}`),
  }
}

const S_IFMT = 0o170000n
const S_IFREG = 0o100000n
const S_IFDIR = 0o040000n
const S_IFLNK = 0o120000n

/** The subset of `fs.Stats` / `fs.BigIntStats` the shared file operations read. */
export interface RemoteStats<N extends number | bigint> {
  readonly dev: N
  readonly ino: N
  readonly size: N
  readonly mode: N
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

/**
 * Turn parsed metadata into a stats object.
 * @param raw - parsed metadata.
 * @param bigint - whether numeric fields are bigints, as `{ bigint: true }` requests.
 * @returns the stats object.
 */
export function toStats(raw: RawStat, bigint: true): RemoteStats<bigint>
export function toStats(raw: RawStat, bigint: false): RemoteStats<number>
export function toStats(raw: RawStat, bigint: boolean): RemoteStats<number> | RemoteStats<bigint>
export function toStats(raw: RawStat, bigint: boolean): RemoteStats<number> | RemoteStats<bigint> {
  const kind = raw.mode & S_IFMT
  const methods = {
    mtimeNs: raw.mtimeNs,
    ctimeNs: raw.ctimeNs,
    isFile: () => kind === S_IFREG,
    isDirectory: () => kind === S_IFDIR,
    isSymbolicLink: () => kind === S_IFLNK,
  }
  if (bigint) return { dev: raw.dev, ino: raw.ino, size: raw.size, mode: raw.mode, ...methods }
  return { dev: Number(raw.dev), ino: Number(raw.ino), size: Number(raw.size), mode: Number(raw.mode), ...methods }
}

/**
 * The version token the shared file operations derive from metadata (`dev:ino:size:mtimeNs:ctimeNs`).
 * @param raw - parsed metadata.
 * @returns the version string.
 */
export function versionOf(raw: RawStat): string {
  return `${raw.dev}:${raw.ino}:${raw.size}:${raw.mtimeNs}:${raw.ctimeNs}`
}

/**
 * The file type of metadata, as the shared file operations name it.
 * @param raw - parsed metadata.
 * @returns `file`, `directory`, `symlink` or `other`.
 */
export function typeOf(raw: RawStat): 'file' | 'directory' | 'symlink' | 'other' {
  const kind = raw.mode & S_IFMT
  if (kind === S_IFLNK) return 'symlink'
  if (kind === S_IFREG) return 'file'
  if (kind === S_IFDIR) return 'directory'
  return 'other'
}

/**
 * Decode base64 command output into bytes.
 * @param text - base64 text, whitespace allowed.
 * @returns the bytes.
 */
export function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text.replace(/\s+/gu, ''), 'base64'))
}

/**
 * Split NUL-separated bytes into UTF-8 strings. A trailing NUL ends the last field.
 * @param bytes - the bytes.
 * @returns the fields.
 */
export function splitNul(bytes: Uint8Array): string[] {
  const fields: string[] = []
  const decoder = new TextDecoder()
  let start = 0
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0) {
      fields.push(decoder.decode(bytes.subarray(start, index)))
      start = index + 1
    }
  }
  if (start < bytes.length) fields.push(decoder.decode(bytes.subarray(start)))
  return fields
}
