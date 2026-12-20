import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import manifest from '../../../../../../resources/terminal/ghostty/manifest.json'
import { GhosttyRuntime, type GhosttyRuntimeOptions } from '../../ghostty/GhosttyRuntime'
import { GhosttyTerminalCore } from '../../ghostty/GhosttyTerminalCore'
import { TerminalBlockIndex } from '../TerminalBlockIndex'
import { TerminalSearch } from '../TerminalSearch'

let assets: GhosttyRuntimeOptions
let runtime: GhosttyRuntime
const terminals: GhosttyTerminalCore[] = []

const theme = {
  foreground: { r: 255, g: 255, b: 255 },
  background: { r: 0, g: 0, b: 0 },
  cursor: { r: 255, g: 255, b: 255 }
}

beforeAll(async () => {
  const assetDir = path.resolve(__dirname, '../../../../../../resources/terminal/ghostty')
  const [wasm, writePtyWasm] = await Promise.all(
    ['ghostty-vt.wasm', 'ghostty-write-pty.wasm'].map((file) => readFile(path.join(assetDir, file)))
  )
  assets = {
    wasm: Uint8Array.from(wasm),
    writePtyWasm: Uint8Array.from(writePtyWasm),
    revision: manifest.ghosttyRevision,
    onLog: () => {}
  }
  runtime = await GhosttyRuntime.create(assets)
})

afterEach(() => {
  for (const terminal of terminals.splice(0)) terminal.dispose()
})

function createCore(cols = 120, rows = 24) {
  const core = GhosttyTerminalCore.create({
    runtime,
    cols,
    rows,
    cellWidth: 8,
    cellHeight: 16,
    scrollbackBytes: 'unlimited',
    theme,
    onPtyData: () => {}
  })
  terminals.push(core)
  return core
}

describe('right margin output', () => {
  const full = '0'.repeat(79) + 'Z'
  const prompt = { kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' } as const

  function start(rows = 24, input = '$ printf\r\n') {
    const core = createCore(80, rows)
    const index = new TerminalBlockIndex(core, 'margin')
    index.boundary({ ...prompt, revision: 1 })
    core.write(input)
    index.boundary({ kind: 'program', revision: 2, command: 'printf' })
    return { core, index, blockId: index.summaries()[0].id }
  }

  it('keeps the last cell in copy, attachment and search through prompt wrap and reflow', () => {
    const { core, index, blockId } = start()
    core.write(full)
    index.boundary(prompt)
    const search = new TerminalSearch('search', 1, { kind: 'block', blockId }, 'Z', core, index)
    function check(x: number, y: number) {
      expect.soft(index.read(blockId, 'output')).toMatchObject({ text: full, block: { reliable: true } })
      expect
        .soft(index.read(blockId, 'block'))
        .toMatchObject({ text: expect.stringMatching(new RegExp('\n' + full + '$')) })
      const range = { start: { x, y }, end: { x, y } }
      expect.soft(search.step(core.revision)).toMatchObject({
        count: 1,
        highlightsLimited: false,
        selected: { range },
        matches: [range]
      })
    }
    check(79, 1)
    core.write('$ ')
    check(79, 1)
    core.resize(40, 24, 8, 16)
    check(39, 2)
    core.resize(100, 24, 8, 16)
    check(79, 1)
    search.close()
  })

  it.each([
    ['short line', full.slice(1), full.slice(1)],
    ['trailing newline', full + '\r\n', full],
    ['hard break', 'line1\r\n' + full, 'line1\n' + full],
    ['soft wrap', '0'.repeat(80) + full, '0'.repeat(80) + full],
    ['cursor moved back to the margin', full + '\x1b[2;80H', full.slice(0, -1)]
  ])('uses the correct output endpoint for %s', (_, bytes, text) => {
    const { core, index, blockId } = start(2)
    core.write(bytes)
    index.boundary(prompt)
    expect(index.read(blockId, 'output')).toMatchObject({ text })
  })

  it('updates running search at the same cursor position and survives bottom-row scrolling', () => {
    const { core, index, blockId } = start(2)
    const search = new TerminalSearch('search', 1, { kind: 'block', blockId }, 'Z', core, index)
    core.write(full.slice(0, -1))
    expect(search.step(core.revision).count).toBe(0)
    core.write('Z')
    expect.soft(search.step(core.revision).count).toBe(1)
    expect.soft(index.read(blockId, 'output')).toMatchObject({ text: full })
    index.boundary(prompt)
    core.write('$ ')
    expect(index.read(blockId, 'output')).toMatchObject({ text: full })
    search.close()
  })

  it.each(['中', '🙂'])('maps both columns of %s before and after reflow', (needle) => {
    const { core, index, blockId } = start()
    const text = '0'.repeat(78) + needle
    core.write(text)
    index.boundary(prompt)
    const search = new TerminalSearch('search', 1, { kind: 'block', blockId }, needle, core, index)
    for (const [cols, x, y] of [
      [80, 78, 1],
      [79, 0, 2]
    ]) {
      if (cols !== 80) core.resize(cols, 24, 8, 16)
      expect(index.read(blockId, 'output')).toMatchObject({ text })
      expect(search.step(core.revision)).toMatchObject({
        count: 1,
        highlightsLimited: false,
        selected: { range: { start: { x, y }, end: { x: x + 1, y } } }
      })
    }
    search.close()
  })

  it('invalidates a completed snapshot when only its last cell is overwritten', () => {
    const { core, index } = start()
    core.write(full)
    index.boundary(prompt)
    expect(index.summaries()[0].reliable).toBe(true)
    core.write('\x1b[2;80HX')
    expect(index.summaries()[0].reliable).toBe(false)
  })

  it('does not count pending wrap inherited from the command as output', () => {
    const { index, blockId } = start(24, full)
    index.boundary(prompt)
    expect(index.read(blockId, 'output')).toMatchObject({ text: '', block: { outputEmpty: true } })
  })

  it('maps a right-edge match in a tall block instead of truncating its span past the mapping budget', () => {
    const cols = 129
    const core = createCore(cols, 24)
    const index = new TerminalBlockIndex(core, 'edge')
    index.boundary({ ...prompt, revision: 1 })
    core.write('$ printf\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'printf' })
    for (let line = 0; line < 40; line++) core.write('0'.repeat(cols - 1) + '\r\n')
    const match = 'MCVedge'
    core.write('0'.repeat(cols - match.length) + match)
    index.boundary(prompt)
    const blockId = index.summaries()[0].id
    const range = { start: { x: cols - match.length, y: 41 }, end: { x: cols - 1, y: 41 } }
    const search = new TerminalSearch('search', 1, { kind: 'block', blockId }, match, core, index)
    expect(search.step(core.revision)).toMatchObject({
      count: 1,
      highlightsLimited: false,
      selected: { range },
      matches: [range]
    })
    search.close()
  })
})

describe('TerminalBlockIndex.searchSnapshot()', () => {
  it('keeps the command and output spans of a match that crosses the boundary', () => {
    const core = createCore(80, 24)
    const index = new TerminalBlockIndex(core, 'boundary')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    // Semantic markers keep the typed command addressable next to its output.
    core.write('\x1b]133;A\x07$ \x1b]133;B\x07echo hello\r\n\x1b]133;C\x07')
    index.boundary({ kind: 'program', revision: 2, command: 'echo hello' })
    core.write('hello\r\n')
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    const block = index.summaries()[0]
    const needle = 'hello\nhello'
    const snapshot = index.searchSnapshot(block.id, needle)
    expect(snapshot.kind).toBe('content')
    if (snapshot.kind !== 'content') throw new Error('Expected a command snapshot')
    expect(snapshot.text).toBe('echo hello\nhello')
    expect(snapshot.mapping.map((span) => [span.start, span.end, span.from.x, span.from.y])).toEqual([
      [5, 6, 7, 0],
      [6, 7, 8, 0],
      [7, 8, 9, 0],
      [8, 9, 10, 0],
      [9, 10, 11, 0],
      [11, 12, 0, 1],
      [12, 13, 1, 1],
      [13, 14, 2, 1],
      [14, 15, 3, 1],
      [15, 16, 4, 1]
    ])
    const range = { start: { x: 7, y: 0 }, end: { x: 4, y: 1 } }
    const search = new TerminalSearch('boundary-search', 1, { kind: 'block', blockId: block.id }, needle, core, index)
    expect(search.step(core.revision)).toMatchObject({
      count: 1,
      highlightsLimited: false,
      selected: { range },
      matches: [range]
    })
    search.close()
    index.dispose()
  })
})

describe('TerminalBlockIndex.read()', () => {
  it('retains trailing multi-code-unit grapheme output when JSON payload exceeds the 60 KiB cap', () => {
    const core = createCore(120, 24)
    // Enable Ghostty Unicode grapheme clustering (mode 2027) so ZWJ emoji clusters stay intact.
    core.write('\x1b[?2027h')

    const index = new TerminalBlockIndex(core, 'grapheme-tail')
    const cwd = `/${'d'.repeat(7999)}`
    const command = 'c'.repeat(8000)
    const emoji = '👨‍👩‍👧‍👦'

    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd })
    core.write(`❯ ${command}\r\n`)
    index.boundary({ kind: 'program', revision: 2, command })

    // 50 lines * 30 emojis = 1,500 graphemes (~37.5 KiB UTF-8 <= 40 KiB format limit),
    // but 16,500+ UTF-16 code units; with 16 KiB of block metadata, serialized JSON > 60 KiB.
    const emojiLine = `${emoji.repeat(30)}\r\n`
    for (let i = 0; i < 50; i++) {
      core.write(emojiLine)
    }
    core.write('TAIL_OK\r\n')
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd })

    const summary = index.summaries()[0]
    expect(summary).toBeDefined()
    expect(summary.reliable).toBe(true)

    const result = index.read(summary.id, 'block')
    expect(result.kind).toBe('content')
    if (result.kind !== 'content') throw new Error('Expected content read')

    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(60 * 1024)
    expect(result.partial).toEqual(['size'])

    const headerEnd = result.text.indexOf('\n', result.text.indexOf('\n') + 1)
    expect(headerEnd).toBeGreaterThan(-1)
    const header = JSON.parse(result.text.slice(0, result.text.indexOf('\n'))) as { partial: string[] }
    expect(header.partial).toEqual(['size'])

    const body = result.text.slice(headerEnd + 1)
    expect(body.endsWith('TAIL_OK')).toBe(true)
    expect(body.isWellFormed()).toBe(true)
    expect(body.match(new RegExp(emoji, 'g'))?.length ?? 0).toBeGreaterThanOrEqual(500)

    index.dispose()
  })

  it('does not duplicate the size partial marker when both the 40 KiB format limit and 60 KiB JSON cap trigger', () => {
    const core = createCore(80, 24)
    const index = new TerminalBlockIndex(core, 'double-size')
    const cwd = '/tmp'
    const command = 'echo quotes'

    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd })
    core.write(`❯ ${command}\r\n`)
    index.boundary({ kind: 'program', revision: 2, command })

    // 650 lines * 71 bytes = 46,150 bytes (> 40 KiB format cap, <= 64 KiB reliability cap).
    // Escaping `"` as `\"` in JSON roughly doubles the ~40 KiB formatted slice past 60 KiB.
    const quoteLine = `${'"'.repeat(70)}\r\n`
    for (let i = 0; i < 650; i++) {
      core.write(quoteLine)
    }
    core.write('END_QUOTES\r\n')
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd })

    const summary = index.summaries()[0]
    expect(summary).toBeDefined()
    expect(summary.reliable).toBe(true)

    const outputRead = index.read(summary.id, 'output')
    expect(outputRead.kind).toBe('content')
    if (outputRead.kind !== 'content') throw new Error('Expected content output read')
    expect(outputRead.partial).toEqual(['size'])
    expect(Buffer.byteLength(JSON.stringify(outputRead))).toBeLessThanOrEqual(60 * 1024)
    expect(outputRead.text.endsWith('END_QUOTES')).toBe(true)

    const blockRead = index.read(summary.id, 'block')
    expect(blockRead.kind).toBe('content')
    if (blockRead.kind !== 'content') throw new Error('Expected content block read')
    expect(blockRead.partial).toEqual(['size'])
    expect(Buffer.byteLength(JSON.stringify(blockRead))).toBeLessThanOrEqual(60 * 1024)

    const header = JSON.parse(blockRead.text.slice(0, blockRead.text.indexOf('\n'))) as { partial: string[] }
    expect(header.partial).toEqual(['size'])
    expect(blockRead.text.endsWith('END_QUOTES')).toBe(true)

    index.dispose()
  })
})
