/**
 * A `SandboxLike` that runs on this machine: commands run with local bash, files are local files. The providers send
 * it the same scripts and file requests they send a Platinum sandbox, so the unit tests exercise the real command
 * text against GNU tools. Error shapes follow the Platinum API (status, code, message).
 */

import { spawn } from 'node:child_process'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ExecOutcome, ProcessEvent, ProcessLike, ProcessRecord, ProcessStart, SandboxLike } from '../../src/sandbox-api.ts'

/** An API-shaped failure. */
function apiError(status: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { status, code })
}

function fileError(error: unknown, path: string): Error {
  const code = (error as { code?: string }).code
  if (code === 'ENOENT') return apiError(404, 'path_not_found', `open ${path}: no such file or directory`)
  if (code === 'EISDIR') return apiError(404, 'not_found', 'is a directory')
  return apiError(500, 'internal', String(error))
}

class LocalProcess implements ProcessLike {
  readonly handle: string
  private readonly events: ProcessEvent[] = []
  private waiters: Array<() => void> = []
  private finished = false
  private record: ProcessRecord | undefined
  private readonly exited: Promise<ProcessRecord>
  private readonly child

  constructor(spec: ProcessStart, id: number) {
    this.handle = `p_local_${id}`
    const [program, ...args] = spec.cmd
    this.child = spawn(program as string, args, {
      cwd: spec.cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/', ...spec.env }, detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdoutOffset = 0
    let stderrOffset = 0
    this.child.stdout.on('data', (data: Buffer) => {
      stdoutOffset += data.length
      this.push({ type: 'stdout', data: new Uint8Array(data), offset: stdoutOffset, dropped: 0 })
    })
    this.child.stderr.on('data', (data: Buffer) => {
      stderrOffset += data.length
      this.push({ type: 'stderr', data: new Uint8Array(data), offset: stderrOffset, dropped: 0 })
    })
    this.exited = new Promise((resolve, reject) => {
      this.child.once('error', reject)
      this.child.once('close', (code, signal) => {
        const number = signal === null ? undefined : ({ SIGKILL: 9, SIGTERM: 15, SIGINT: 2 } as Record<string, number>)[signal]
        this.record = { running: false, exit_code: code ?? 128 + (number ?? 0), timed_out: false, ...number === undefined ? {} : { signal: number } }
        this.push({
          type: 'exit', exit_code: this.record.exit_code, stdout_offset: stdoutOffset, stderr_offset: stderrOffset,
          ...number === undefined ? {} : { signal: number },
        })
        this.finished = true
        this.wake()
        resolve(this.record)
      })
    })
    // A child that never spawned rejects `started()`; `wait()` callers see the same rejection.
    this.exited.catch(() => undefined)
  }

  /** Resolves once the child spawned, rejects when it could not. */
  started(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.child.once('spawn', () => { resolve() })
      this.child.once('error', reject)
    })
  }

  private push(event: ProcessEvent): void {
    this.events.push(event)
    this.wake()
  }

  private wake(): void {
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter()
  }

  async *stream(): AsyncIterable<ProcessEvent> {
    let index = 0
    for (;;) {
      while (index < this.events.length) {
        const event = this.events[index++] as ProcessEvent
        yield event
        if (event.type === 'exit') return
      }
      if (this.finished && index >= this.events.length) return
      await new Promise<void>((resolve) => { this.waiters.push(resolve) })
    }
  }

  async stdin(data: string | Uint8Array, opts?: { close?: boolean }): Promise<unknown> {
    this.child.stdin.write(data)
    if (opts?.close === true) this.child.stdin.end()
    return { written: data.length, closed: opts?.close === true }
  }

  async kill(): Promise<unknown> {
    if (this.record === undefined && this.child.pid !== undefined) {
      try {
        process.kill(-this.child.pid, 'SIGKILL')
      } catch (_gone) {
        // Already exited.
      }
    }
    return { ok: true, handle: this.handle }
  }

  wait(): Promise<ProcessRecord> {
    return this.exited
  }
}

/** Local stand-in for a Platinum sandbox. */
export class LocalSandbox implements SandboxLike {
  readonly id = 'sbx_local'
  deleted = false
  execCount = 0
  private processes = 0

  async exec(cmd: string[], opts?: { timeoutMs?: number }): Promise<ExecOutcome> {
    this.execCount += 1
    const [program, ...args] = cmd
    return new Promise((resolve, reject) => {
      const child = spawn(program as string, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: opts?.timeoutMs })
      const out: Buffer[] = []
      const err: Buffer[] = []
      child.stdout.on('data', (data: Buffer) => out.push(data))
      child.stderr.on('data', (data: Buffer) => err.push(data))
      child.once('error', reject)
      child.once('close', (code) => {
        resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), exit_code: code ?? 1 })
      })
    })
  }

  readonly files = {
    read: async (path: string): Promise<Uint8Array> => {
      try {
        return new Uint8Array(await readFile(path))
      } catch (error) {
        throw fileError(error, path)
      }
    },
    readRange: async (path: string, opts: { offset: number; length: number }): Promise<{ data: Uint8Array; totalBytes: number; eof: boolean }> => {
      if (opts.length <= 0) throw apiError(400, 'bad_request', 'limit must be a positive integer')
      let handle
      try {
        handle = await open(path, 'r')
        const info = await handle.stat()
        if (info.isDirectory()) throw Object.assign(new Error('is a directory'), { code: 'EISDIR' })
        const buffer = Buffer.alloc(opts.length)
        const { bytesRead } = await handle.read(buffer, 0, opts.length, opts.offset)
        return { data: new Uint8Array(buffer.subarray(0, bytesRead)), totalBytes: info.size, eof: opts.offset + bytesRead >= info.size }
      } catch (error) {
        throw fileError(error, path)
      } finally {
        await handle?.close()
      }
    },
    write: async (path: string, body: Uint8Array | string): Promise<void> => {
      await mkdir(dirname(path), { recursive: true })
      try {
        await writeFile(path, body)
      } catch (error) {
        if ((error as { code?: string }).code === 'EISDIR') throw apiError(409, 'not_a_file', `cannot write ${path}: it is a directory`)
        throw fileError(error, path)
      }
    },
  }

  readonly process = {
    start: async (spec: ProcessStart): Promise<ProcessLike> => {
      const child = new LocalProcess(spec, ++this.processes)
      try {
        await child.started()
      } catch (error) {
        throw apiError(400, 'bad_request', `start: ${String(error)}`)
      }
      return child
    },
  }

  async delete(): Promise<void> {
    this.deleted = true
  }
}
