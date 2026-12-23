import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { FsError, type FileSystem } from '@deepseek-ai/dsh-fs'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { mount, type Mounted } from './mount.ts'

let m: Mounted
let fs: FileSystem

beforeEach(async () => {
  m = await mount()
  fs = m.ctx.fs
})
afterEach(async () => {
  await m.dispose()
})

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    expect(error).toBeInstanceOf(FsError)
    return (error as FsError).code
  }
}

describe('resolve', () => {
  it('resolves relative paths against the workdir and creates the workdir on first use', async () => {
    const target = await fs.resolve('notes.txt')
    expect(fs.processPath(target)).toBe(join(m.workdir, 'notes.txt'))
    expect(target.displayPath).toBe(join(m.workdir, 'notes.txt'))
    expect((await stat(m.workdir)).isDirectory()).toBe(true)
    expect(m.factoryCalls).toBe(1)
  })

  it('gives a symlink and its target one identity', async () => {
    await mkdir(join(m.workdir, 'real'), { recursive: true })
    await symlink(join(m.workdir, 'real'), join(m.workdir, 'alias'))
    const viaAlias = await fs.resolve('alias/file.txt')
    const direct = await fs.resolve('real/file.txt')
    expect(viaAlias.targetKey).toBe(direct.targetKey)
    expect(viaAlias.displayPath).toBe(join(m.workdir, 'alias/file.txt'))
  })

  it('builds file URLs and containment from sandbox paths', async () => {
    const dir = await fs.resolve('.')
    const child = await fs.resolve('a b/c.txt')
    expect(fs.contains(dir, child)).toBe(true)
    expect(fs.contains(child, dir)).toBe(false)
    expect(fs.fileUrl(child)).toBe(`file://${join(m.workdir, 'a%20b/c.txt')}`)
  })
})

describe('write and read', () => {
  it('creates, reads, and replaces text with diff bases', async () => {
    const target = await fs.resolve('hello.txt')
    expect(await fs.stat(target)).toBeUndefined()
    const created = await fs.writeText(target, 'one\ntwo\n', { kind: 'createIfAbsent' })
    expect(created.operation).toBe('create')
    expect(created.before).toBeNull()
    expect(await fs.readText(target)).toBe('one\ntwo\n')
    const info = await fs.stat(target)
    expect(info).toMatchObject({ type: 'file', size: 8, version: created.version })
    const updated = await fs.writeText(target, 'three\n', { kind: 'replaceIfVersion', version: created.version })
    expect(updated).toMatchObject({ operation: 'update', before: 'one\ntwo\n', after: 'three\n' })
    expect(await readFile(join(m.workdir, 'hello.txt'), 'utf8')).toBe('three\n')
  })

  it('refuses a blind overwrite and a stale replacement', async () => {
    const target = await fs.resolve('guarded.txt')
    const first = await fs.writeText(target, 'a')
    expect(await code(fs.writeText(target, 'b', { kind: 'createIfAbsent' }))).toBe('FS_NOT_OBSERVED')
    await writeFile(join(m.workdir, 'guarded.txt'), 'changed elsewhere')
    expect(await code(fs.writeText(target, 'c', { kind: 'replaceIfVersion', version: first.version }))).toBe('FS_STALE_VERSION')
    expect(await readFile(join(m.workdir, 'guarded.txt'), 'utf8')).toBe('changed elsewhere')
  })

  it('keeps the mode of a replaced file and leaves no staging directory', async () => {
    const path = join(m.workdir, 'run.sh')
    await mkdir(m.workdir, { recursive: true })
    await writeFile(path, '#!/bin/sh\n')
    await chmod(path, 0o755)
    const target = await fs.resolve('run.sh')
    await fs.writeText(target, '#!/bin/sh\necho hi\n')
    expect((await stat(path)).mode & 0o777).toBe(0o755)
    const entries = await fs.listDir(await fs.resolve('.'))
    expect(entries.map(entry => entry.name)).toEqual(['run.sh'])
  })

  it('writes and reads exact bytes and byte windows', async () => {
    const target = await fs.resolve('blob.bin')
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 10])
    expect((await fs.writeBytes(target, bytes)).operation).toBe('create')
    expect(await fs.readBytes(target, undefined, 100)).toEqual(bytes)
    expect(await fs.readByteRange(target, { offset: 3, length: 2 })).toEqual(new Uint8Array([250, 251]))
    expect(await fs.readByteRange(target, { offset: 50, length: 2 })).toEqual(new Uint8Array())
    expect(await code(fs.readBytes(target, undefined, 3))).toBe('FS_TOO_LARGE')
    expect(await code(fs.readText(target))).toBe('FS_NOT_TEXT')
  })

  it('streams large text in chunks across a split character', async () => {
    const target = await fs.resolve('big.txt')
    const text = 'é'.repeat(700_000)
    await fs.writeText(target, text)
    let joined = ''
    for await (const chunk of await fs.streamText(target)) joined += chunk
    expect(joined).toBe(text)
  })

  it('reports missing files and directories with the shared codes', async () => {
    expect(await code(fs.readText(await fs.resolve('missing.txt')))).toBe('FS_NOT_FOUND')
    await mkdir(join(m.workdir, 'dir'), { recursive: true })
    expect(await code(fs.readText(await fs.resolve('dir')))).toBe('FS_NOT_REGULAR_FILE')
    expect(await code(fs.readByteRange(await fs.resolve('dir'), { offset: 0, length: 1 }))).toBe('FS_NOT_REGULAR_FILE')
    expect(await code(fs.listDir(await fs.resolve('missing-dir')))).toBe('FS_NOT_FOUND')
    expect(await code(fs.listDir(await fs.resolve('missing.txt')))).toBe('FS_NOT_FOUND')
  })
})

describe('edit, patch, delete, move', () => {
  it('edits literal text and keeps CRLF line endings', async () => {
    const path = join(m.workdir, 'crlf.txt')
    await mkdir(m.workdir, { recursive: true })
    await writeFile(path, 'alpha\r\nbeta\r\n')
    const target = await fs.resolve('crlf.txt')
    const outcome = await fs.editText(target, { oldString: 'beta', newString: 'gamma', replaceAll: false })
    expect(outcome.before).toBe('alpha\nbeta\n')
    expect(outcome.after).toBe('alpha\ngamma\n')
    expect(await readFile(path, 'utf8')).toBe('alpha\r\ngamma\r\n')
    expect(await code(fs.editText(target, { oldString: 'nope', newString: 'x', replaceAll: false }))).toBe('FS_EDIT_NOT_FOUND')
  })

  it('rejects an ambiguous edit and an edit based on an old version', async () => {
    const target = await fs.resolve('twice.txt')
    const written = await fs.writeText(target, 'x x')
    expect(await code(fs.editText(target, { oldString: 'x', newString: 'y', replaceAll: false }))).toBe('FS_AMBIGUOUS_EDIT')
    await fs.editText(target, { oldString: 'x', newString: 'y', replaceAll: true })
    expect(await code(fs.editText(target, { oldString: 'y', newString: 'z', replaceAll: true }, { version: written.version }))).toBe('FS_STALE_VERSION')
  })

  it('applies parsed patch hunks', async () => {
    const target = await fs.resolve('p.txt')
    await fs.writeText(target, 'a\nb\nc\n')
    const [operation] = parsePatch('*** Begin Patch\n*** Update File: p.txt\n@@\n a\n-b\n+B\n c\n*** End Patch')
    if (operation?.kind !== 'update') throw new Error('expected an update operation')
    const outcome = await fs.patchText(target, operation.hunks)
    expect(outcome.after).toBe('a\nB\nc\n')
    expect(await readFile(join(m.workdir, 'p.txt'), 'utf8')).toBe('a\nB\nc\n')
  })

  it('deletes and moves files', async () => {
    const source = await fs.resolve('from.txt')
    const destination = await fs.resolve('sub/to.txt')
    await fs.writeText(source, 'moved\n')
    const moved = await fs.moveFile(source, destination, {})
    expect(moved.sourceDeleted).toBe(true)
    expect(moved.destination.operation).toBe('create')
    expect(await fs.stat(source)).toBeUndefined()
    expect(await fs.readText(destination)).toBe('moved\n')
    expect((await fs.deleteFile(destination)).before).toBe('moved\n')
    expect(await fs.stat(destination)).toBeUndefined()
    expect(await code(fs.moveFile(destination, destination, {}))).toBe('FS_SAME_TARGET')
  })
})

describe('listDir', () => {
  it('lists entries in name order with the versions stat reports, following links', async () => {
    await mkdir(join(m.workdir, 'b-dir'), { recursive: true })
    await writeFile(join(m.workdir, 'c.txt'), 'ccc')
    await writeFile(join(m.workdir, 'a file.txt'), 'a')
    await symlink(join(m.workdir, 'c.txt'), join(m.workdir, 'link'))
    await symlink(join(m.workdir, 'nowhere'), join(m.workdir, 'broken'))
    const entries = await fs.listDir(await fs.resolve('.'))
    expect(entries.map(entry => [entry.name, entry.type])).toEqual([
      ['a file.txt', 'file'], ['b-dir', 'directory'], ['broken', 'other'], ['c.txt', 'file'], ['link', 'file'],
    ])
    const c = entries.find(entry => entry.name === 'c.txt')
    const link = entries.find(entry => entry.name === 'link')
    expect(c?.size).toBe(3)
    expect(link?.target.targetKey).toBe(c?.target.targetKey)
    expect(c?.version).toBe((await fs.stat(c!.target))?.version)
    expect(link?.target.displayPath).toBe(join(m.workdir, 'link'))
  })
})
