/**
 * `ctx.fs` backed by the Platinum sandbox. Paths, identities and contents are the sandbox's. The read, write, edit,
 * patch, delete and move rules are DeepSeek Harness's own (`@deepseek-ai/dsh-util-file-operations`), run over a
 * `node:fs/promises` subset that reaches the sandbox, so version guards, line endings, binary rejection and atomic
 * publication behave as they do on a local disk.
 * @module dsh-platinum/fs
 */

import { posix } from 'node:path'
import type * as nodeFs from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { FileSystem, FsError } from '@deepseek-ai/dsh-fs'
import type {
  FsDeleteOutcome, FsDirEntry, FsEditOutcome, FsEditRequest, FsInfo, FsMoveOutcome, FsPathInfo, FsTarget, FsVersion,
  FsWriteBytesOutcome, FsWriteIntent, FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import {
  fileOperation, fileOperationError, fileOperations,
  type FileOperationRequest, type FileOperationResults, type SharedFileOperations,
} from '@deepseek-ai/dsh-util-file-operations'
import type { SandboxLike } from './sandbox-api.ts'
import { RemoteFs, apiErrno } from './remote-fs.ts'
import {
  STAT_FORMAT, errnoOf, fromBase64, parseStatLine, parseTimestamp, q, runScript, splitNul, typeOf, versionOf,
  type RawStat,
} from './remote.ts'
import type {} from './service.ts'

/** Provider settings. */
export interface Config {
  /** Exclusive byte bound on the previous-content basis a write or delete returns for diffs. */
  diffBasisMaxBytes: number
}

/** Bytes per ranged request when streaming text. */
const STREAM_CHUNK_BYTES = 1024 * 1024

/** `find -printf %y` type letters mapped to `st_mode` type bits. */
const FIND_TYPE_BITS: Record<string, bigint> = {
  f: 0o100000n, d: 0o040000n, l: 0o120000n, p: 0o010000n, s: 0o140000n, c: 0o020000n, b: 0o060000n,
}

type ListResult = FileOperationResults['list']

/**
 * List a directory in one command: its own metadata, then each entry's name, type and metadata, with symbolic links
 * resolved. Produces what the shared `list` operation produces, without one round trip per entry.
 * @param sandbox - the sandbox.
 * @param request - the shared `list` request.
 * @param signal - cancels the command.
 * @returns the entries in name order.
 */
async function listDirectory(
  sandbox: SandboxLike, request: Extract<FileOperationRequest, { op: 'list' }>, signal: AbortSignal | undefined,
): Promise<ListResult> {
  const { path, display } = request
  const script = [
    'set -o pipefail',
    `d=${q(path)}`,
    '{',
    `  s=$(stat -L -c ${q(STAT_FORMAT)} -- "$d" 2>&1) || { printf '%s\\n' "$s" >&2; exit 3; }`,
    `  printf 'D\\0%s\\0' "$s"`,
    '  if [ -d "$d" ]; then',
    '    cd -- "$d" || exit 4',
    `    find . -mindepth 1 -maxdepth 1 -printf 'E\\0%P\\0%y\\0%D %i %s %T@ %C@ %m\\0' || exit 5`,
    `    find . -mindepth 1 -maxdepth 1 -type l -printf '%P\\0' | while IFS= read -r -d '' n; do`,
    '      r=$(realpath -ez -- "$n" 2>/dev/null | base64 -w0) || r=',
    `      t=$(stat -L -c ${q(STAT_FORMAT)} -- "$n" 2>/dev/null) || t=`,
    `      printf 'L\\0%s\\0%s\\0%s\\0' "$n" "$r" "$t"`,
    '    done',
    '  fi',
    '} | base64 -w0',
  ].join('\n')
  if (signal?.aborted === true) throw new FsError('list aborted', 'FS_ABORTED')
  const result = await runScript(sandbox, script, signal)
  if (result.exitCode !== 0) {
    const errno = errnoOf(result.stderr)
    if (errno === 'ENOENT' || errno === 'ENOTDIR') throw new FsError(`cannot list "${display}": not found`, 'FS_NOT_FOUND')
    if (errno === 'EACCES' || errno === 'EPERM') throw new FsError(`cannot list "${display}": permission denied`, 'FS_PERMISSION_DENIED')
    throw new FsError(`cannot list "${display}": ${result.stderr.trim()}`, 'FS_IO_ERROR')
  }
  const fields = splitNul(fromBase64(result.stdout))
  let index = 0
  const next = (): string => fields[index++] ?? ''
  if (next() !== 'D') throw new FsError(`cannot list "${display}": unexpected listing output`, 'FS_IO_ERROR')
  const own = parseStatLine(next())
  if (typeOf(own) !== 'directory') throw new FsError(`cannot list "${display}": not a directory`, 'FS_NOT_DIRECTORY')
  const entries = new Map<string, { type: string; raw: RawStat }>()
  const links = new Map<string, { real: string | null; raw: RawStat | null }>()
  while (index < fields.length) {
    const tag = next()
    if (tag === 'E') {
      const name = next()
      const type = next()
      const [dev = '0', ino = '0', size = '0', mtime = '0', ctime = '0', perm = '0'] = next().split(' ')
      entries.set(name, {
        type,
        raw: {
          dev: BigInt(dev), ino: BigInt(ino), size: BigInt(size), mtimeNs: parseTimestamp(mtime), ctimeNs: parseTimestamp(ctime),
          mode: (FIND_TYPE_BITS[type] ?? 0n) | BigInt(`0o${perm}`),
        },
      })
    } else if (tag === 'L') {
      const name = next()
      const real = next()
      const stat = next()
      const [decoded] = real === '' ? [] : splitNul(fromBase64(real))
      links.set(name, { real: decoded ?? null, raw: stat === '' ? null : parseStatLine(stat) })
    } else if (tag !== '') {
      throw new FsError(`cannot list "${display}": unexpected listing output`, 'FS_IO_ERROR')
    }
  }
  const describe = (raw: RawStat) => ({ version: versionOf(raw), type: typeOf(raw), size: Number(raw.size), mode: Number(raw.mode & 0o777n) })
  const out: ListResult = []
  for (const name of [...entries.keys()].sort((left, right) => left.localeCompare(right))) {
    const entry = entries.get(name) as { type: string; raw: RawStat }
    const childDisplay = posix.resolve(display, name)
    if (entry.type === 'l') {
      const link = links.get(name)
      const real = link?.real ?? posix.join(path, name)
      out.push({ name, display: childDisplay, real, info: link?.raw == null ? null : describe(link.raw) })
    } else {
      out.push({ name, display: childDisplay, real: posix.join(path, name), info: describe(entry.raw) })
    }
  }
  return out
}

/** The filesystem of the Platinum sandbox. */
export class PlatinumFileSystem extends FileSystem {
  static inject = ['platinum']

  static Config: z<Config> = z.object({
    diffBasisMaxBytes: z.natural().default(10 * 1024 * 1024).description('Exclusive byte bound on the diff basis of a write or delete.'),
  })

  private readonly files: SharedFileOperations
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(ctx: Context, config: Config) {
    super(ctx)
    this.files = fileOperations((request, signal) => this.run(request, signal), {
      keyOf: real => real,
      pathOf: target => String(target.targetKey),
      cwd: undefined,
      basisMaxBytes: config.diffBasisMaxBytes,
    })
  }

  private async run<R extends FileOperationRequest>(request: R, signal?: AbortSignal): Promise<FileOperationResults[R['op']]> {
    const sandbox = await this.sandbox(signal)
    const remote = new RemoteFs(sandbox, signal)
    let settled = false
    try {
      const result = request.op === 'list'
        ? await listDirectory(sandbox, request as Extract<FileOperationRequest, { op: 'list' }>, signal)
        : await fileOperation(request, {
          fs: remote as unknown as typeof nodeFs,
          path: posix,
          platform: 'linux',
          cwd: this.ctx.platinum.workdir,
          ...signal === undefined ? {} : { signal },
        })
      await remote.settle()
      settled = true
      return result as FileOperationResults[R['op']]
    } catch (error) {
      if (!settled) await remote.settle().catch(() => undefined)
      throw this.fsError(error, request.op, signal)
    }
  }

  private async sandbox(signal?: AbortSignal): Promise<SandboxLike> {
    try {
      return await this.ctx.platinum.ready(signal)
    } catch (error) {
      if (signal?.aborted === true) throw new FsError('filesystem operation aborted', 'FS_ABORTED', { cause: error })
      throw new FsError(`Platinum sandbox unavailable: ${error instanceof Error ? error.message : String(error)}`, 'FS_IO_ERROR', { cause: error })
    }
  }

  private fsError(error: unknown, verb: string, signal: AbortSignal | undefined): unknown {
    const typed = fileOperationError(error)
    if (typed instanceof FsError) return typed
    if (signal?.aborted === true) return new FsError(`${verb} aborted`, 'FS_ABORTED', { cause: error })
    if (typed instanceof Error && (typed as { code?: unknown }).code !== undefined) {
      return new FsError(`${verb} failed in the Platinum sandbox: ${typed.message}`, 'FS_IO_ERROR', { cause: typed })
    }
    return typed
  }

  private withLocks<T>(keys: string[], op: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(keys)].sort()
    const acquire = async (index: number): Promise<T> => {
      const key = ordered[index]
      if (key === undefined) return op()
      const prior = this.locks.get(key) ?? Promise.resolve()
      const run = prior.then(() => acquire(index + 1))
      const tail = run.then(() => undefined, () => undefined)
      this.locks.set(key, tail)
      try {
        return await run
      } finally {
        if (this.locks.get(key) === tail) this.locks.delete(key)
      }
    }
    return acquire(0)
  }

  override resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    return this.files.resolve(path, opts)
  }

  override processPath(target: FsTarget): string {
    return String(target.targetKey)
  }

  override fileUrl(target: FsTarget): string {
    const url = new URL('file:///')
    url.pathname = this.processPath(target)
    return url.href
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const relative = posix.relative(this.processPath(parent), this.processPath(child))
    return relative === '' || (relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative))
  }

  override stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    return this.files.stat(target, signal)
  }

  override lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    return this.files.lstat(path, opts, signal)
  }

  override readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    return this.files.readText(target, signal)
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const info = await this.stat(target, signal)
    if (info === undefined) throw new FsError(`cannot read "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    if (info.type !== 'file') throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    const sandbox = await this.sandbox(signal)
    const path = this.processPath(target)
    const display = target.displayPath
    const fail = (error: unknown) => this.fsError(error, 'read', signal)
    return (async function* () {
      const remote = new RemoteFs(sandbox, signal)
      let offset = 0
      let tail = new Uint8Array()
      for (;;) {
        if (signal?.aborted === true) throw new FsError('read aborted', 'FS_ABORTED')
        let chunk: { data: Uint8Array; eof: boolean }
        let step: FileOperationResults['text']
        try {
          chunk = await remote.readRange(path, offset, STREAM_CHUNK_BYTES)
          const final = chunk.eof || chunk.data.length === 0
          step = await fileOperation({ op: 'text', bytes: chunk.data, tail, offset, final, display }, {
            fs: remote as unknown as typeof nodeFs, path: posix, platform: 'linux', cwd: '/',
          })
        } catch (error) {
          throw fail(error)
        }
        offset += chunk.data.length
        tail = new Uint8Array(step.tail)
        if (step.text.length > 0) yield step.text
        if (chunk.eof || chunk.data.length === 0) return
      }
    })()
  }

  override readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    return this.files.readBytes(target, signal, maxBytes)
  }

  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    if (range.length === 0) return new Uint8Array()
    const sandbox = await this.sandbox(signal)
    try {
      return (await new RemoteFs(sandbox, signal).readRange(this.processPath(target), range.offset, range.length)).data
    } catch (error) {
      const mapped = apiErrno(error, 'read', target.displayPath)
      const code = (mapped as { code?: unknown }).code
      if (code === 'ENOENT') throw new FsError(`cannot read "${target.displayPath}": not found`, 'FS_NOT_FOUND', { cause: error })
      if (code === 'EISDIR') throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE', { cause: error })
      throw this.fsError(mapped, 'read', signal)
    }
  }

  override listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    return this.files.listDir(target, signal)
  }

  override writeText(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal): Promise<FsWriteOutcome> {
    return this.withLocks([target.targetKey], () => this.files.writeText(target, content, expected, signal))
  }

  override writeBytes(target: FsTarget, data: Uint8Array, expected?: FsWriteIntent, signal?: AbortSignal): Promise<FsWriteBytesOutcome> {
    return this.withLocks([target.targetKey], () => this.files.writeBytes(target, data, expected, signal))
  }

  override editText(target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal): Promise<FsEditOutcome> {
    return this.withLocks([target.targetKey], () => this.files.editText(target, edit, expected, signal))
  }

  override patchText(target: FsTarget, hunks: readonly PatchHunk[], expected?: { version: FsVersion }, signal?: AbortSignal): Promise<FsEditOutcome> {
    return this.withLocks([target.targetKey], () => this.files.patchText(target, hunks, expected, signal))
  }

  override deleteFile(target: FsTarget, expected?: { version: FsVersion }, signal?: AbortSignal): Promise<FsDeleteOutcome> {
    return this.withLocks([target.targetKey], () => this.files.deleteFile(target, expected, signal))
  }

  override moveFile(
    source: FsTarget, destination: FsTarget, options: Parameters<FileSystem['moveFile']>[2], signal?: AbortSignal,
  ): Promise<FsMoveOutcome> {
    if (source.targetKey === destination.targetKey) {
      return Promise.reject(new FsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET'))
    }
    return this.withLocks([source.targetKey, destination.targetKey], () => this.files.moveFile(source, destination, options, signal))
  }
}

export default PlatinumFileSystem
