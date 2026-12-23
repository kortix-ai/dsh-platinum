import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { errnoOf, parseStatLine, parseTimestamp, q, splitNul, toStats, typeOf, versionOf } from '../../src/remote.ts'
import { OutputBuffer } from '../../src/output.ts'
import { segment } from '../../src/spill-store.ts'
import { apiErrno } from '../../src/remote-fs.ts'
import { mount } from './mount.ts'

describe('remote helpers', () => {
  it('quotes words bash reads back unchanged', () => {
    for (const word of ["it's", 'a b', '$HOME', '`x`', 'new\nline', '']) {
      expect(execFileSync('bash', ['-c', `printf %s ${q(word)}`]).toString()).toBe(word)
    }
  })

  it('parses stat lines and timestamps', () => {
    const raw = parseStatLine('64768 94 12 1795241439.835379048 1795241440.5 81a4\n')
    expect(raw).toMatchObject({ dev: 64768n, ino: 94n, size: 12n, mtimeNs: 1795241439835379048n, ctimeNs: 1795241440500000000n })
    expect(typeOf(raw)).toBe('file')
    expect(versionOf(raw)).toBe('64768:94:12:1795241439835379048:1795241440500000000')
    expect(toStats(raw, false).size).toBe(12)
    expect(toStats(raw, true).isFile()).toBe(true)
    expect(typeOf(parseStatLine('1 2 3 4 5 41ed'))).toBe('directory')
    expect(typeOf(parseStatLine('1 2 3 4 5 a1ff'))).toBe('symlink')
    expect(parseTimestamp('1700000000.1234567890')).toBe(1700000000123456789n)
    expect(() => parseStatLine('garbage')).toThrow(/unexpected stat output/)
  })

  it('classifies GNU and API error messages', () => {
    expect(errnoOf("realpath: '/x': No such file or directory")).toBe('ENOENT')
    expect(errnoOf('ln: failed to create hard link: File exists')).toBe('EEXIST')
    expect(errnoOf('something else')).toBe('EIO')
    expect((apiErrno(Object.assign(new Error('open /x: no such file'), { status: 404, code: 'path_not_found' }), 'open', '/x') as { code: string }).code).toBe('ENOENT')
    expect((apiErrno(Object.assign(new Error('is a directory'), { status: 404, code: 'not_found' }), 'open', '/x') as { code: string }).code).toBe('EISDIR')
    const network = new Error('socket hang up')
    expect(apiErrno(network, 'open', '/x')).toBe(network)
  })

  it('splits NUL-separated fields', () => {
    expect(splitNul(new TextEncoder().encode('a\0b c\0\0'))).toEqual(['a', 'b c', ''])
  })
})

describe('OutputBuffer', () => {
  const bytes = (text: string) => new TextEncoder().encode(text)

  it('reads incrementally by whole-stream offset and keeps the tail', () => {
    const buffer = new OutputBuffer(8)
    buffer.append(bytes('hello '))
    expect(buffer.readFrom(0)).toEqual({ text: 'hello ', nextOffset: 6, lossy: false })
    buffer.append(bytes('world'))
    expect(buffer.length).toBe(11)
    expect(buffer.truncated).toBe(true)
    expect(buffer.readFrom(6)).toEqual({ text: 'world', nextOffset: 11, lossy: false })
    expect(buffer.readFrom(0)).toEqual({ text: 'lo world', nextOffset: 11, lossy: true })
    expect(buffer.readFrom(11)).toEqual({ text: '', nextOffset: 11, lossy: false })
  })

  it('records a gap and ignores replayed bytes', () => {
    const buffer = new OutputBuffer(100)
    buffer.append(bytes('abc'), 0)
    buffer.append(bytes('xyz'), 10)
    expect(buffer.readFrom(0)).toEqual({ text: 'xyz', nextOffset: 13, lossy: true })
    buffer.append(bytes('yz!'), 11)
    expect(buffer.readFrom(10).text).toBe('xyz!')
  })
})

describe('spill store', () => {
  it('saves oversized results as sandbox files the model can read', async () => {
    const m = await mount()
    try {
      const ref = await m.ctx.spillStore.saveText({
        owner: { sessionId: 'session/1' as never },
        source: { kind: 'tool', toolName: 'bash', callId: 'c1' as never, label: 'bash' },
        suggestedName: '../out put.txt',
        content: 'x'.repeat(5000),
      })
      expect(ref.bytes).toBe(5000)
      expect(String(ref.locator).startsWith(`${m.root}/spill/session_1/`)).toBe(true)
      expect(String(ref.locator)).not.toContain('..')
      const target = await m.ctx.fs.resolve(String(ref.locator))
      expect(await m.ctx.fs.readText(target)).toBe('x'.repeat(5000))
    } finally {
      await m.dispose()
    }
    expect(segment('')).toBe('_')
  })
})
