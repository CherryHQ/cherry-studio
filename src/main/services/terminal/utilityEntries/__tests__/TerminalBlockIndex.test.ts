import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import manifest from '../../../../../../resources/terminal/ghostty/manifest.json'
import { GhosttyRuntime, type GhosttyRuntimeOptions } from '../../ghostty/GhosttyRuntime'
import { GhosttyTerminalCore } from '../../ghostty/GhosttyTerminalCore'
import { TerminalBlockIndex } from '../TerminalBlockIndex'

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

const euroLine = '€'.repeat(235)

function completedBlock(output = (euroLine + '\r\n').repeat(121) + 'TAILMARK') {
  const core = createCore(240, 128)
  const index = new TerminalBlockIndex(core, 'large')
  index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
  core.write('$ lines\r\n')
  index.boundary({ kind: 'program', revision: 2, command: 'lines' })
  core.write(output + '\r\n')
  index.written()
  index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
  return { core, index, id: index.summaries()[0].id }
}

describe('completed terminal blocks on a large screen', () => {
  it.each([121, 80])('keeps the newest output suffix for %i visible rows', (lines) => {
    const { index, id } = completedBlock((euroLine + '\r\n').repeat(lines) + 'TAILMARK')
    const output = index.read(id, 'output')
    expect.soft(index.summaries()[0]).toMatchObject({ status: 'completed', exitCode: 0, reliable: true })
    expect(output).toMatchObject({ kind: 'content', partial: ['size'] })
    if (output.kind !== 'content') throw new Error('Expected output')
    expect(Buffer.byteLength(output.text)).toBe(40956)
    expect(output.text).toBe((euroLine + '\n').repeat(58) + 'TAILMARK')

    const block = index.read(id, 'block')
    expect(block).toMatchObject({ kind: 'content', partial: ['size'] })
    if (block.kind !== 'content') throw new Error('Expected block')
    expect(Buffer.byteLength(JSON.stringify(block))).toBeLessThanOrEqual(60 * 1024)
    expect(JSON.parse(block.text.split('\n')[0])).toMatchObject({ partial: ['size'] })
    expect(block.text.endsWith(output.text)).toBe(true)
    index.dispose()
  })

  it.each([3, 120])('rejects an overwrite at row %i of a large block', (row) => {
    const { core, index, id } = completedBlock()
    expect(index.summaries()[0].reliable).toBe(true)
    core.write('\x1b[' + row + ';1HREPLACED')
    expect(index.summaries()[0].reliable).toBe(false)
    expect(index.read(id, 'output')).toEqual({ kind: 'unavailable' })
    index.dispose()
  })

  it.each(['\x1b[H\x1b[2J', '\r\n'.repeat(128) + '\x1b[3J'])('retires a cleared or evicted block (%#)', (erase) => {
    const { core, index, id } = completedBlock()
    core.write(erase)
    expect(index.summaries()).toEqual([])
    expect(index.read(id, 'output')).toEqual({ kind: 'unavailable' })
    index.dispose()
  })

  it.each([undefined, ('€'.repeat(239) + ' ').repeat(120) + 'TAILMARK'])(
    'retains the tail across reflow (%#)',
    (output) => {
      const { core, index, id } = completedBlock(output)
      core.resize(80, 128, 8, 16)
      expect(index.read(id, 'output')).toMatchObject({
        kind: 'content',
        partial: ['size'],
        text: expect.stringMatching(/TAILMARK$/)
      })
      index.dispose()
    }
  )

  it.each([60, 100])('rejects an overwrite at row %i of the surviving tail after pruning history', (row) => {
    const { core, index, id } = completedBlock()
    core.write('\r\n'.repeat(20) + '\x1b[3J')
    const output = index.read(id, 'output')
    expect(output).toMatchObject({ kind: 'content', partial: ['history', 'size'] })
    if (output.kind !== 'content') throw new Error('Expected output')
    expect(Buffer.byteLength(output.text)).toBe(40956)
    expect(output.text.endsWith('TAILMARK')).toBe(true)

    core.write('\x1b[' + row + ';1HREPLACED')
    expect.soft(index.summaries()[0].reliable).toBe(false)
    expect(index.read(id, 'output')).toEqual({ kind: 'unavailable' })
    index.dispose()
  })

  it.each([2, 3])('rejects an overwrite followed by scrolling %i rows in the same write', (rows) => {
    const { core, index, id } = completedBlock('ORIGINAL')
    core.write('\x1b[2;1HREPLACED\x1b[128;1H' + '\r\n'.repeat(rows))
    expect.soft(index.summaries()[0].reliable).toBe(false)
    expect(index.read(id, 'output')).toEqual({ kind: 'unavailable' })
    index.dispose()
  })

  it('keeps unchanged history readable and detects overwrites after growing the viewport', () => {
    const { core, index, id } = completedBlock('ORIGINAL')
    core.write('\x1b[128;1H\r\n\r\n\r\n')
    expect(index.summaries()[0].reliable).toBe(true)
    expect(index.read(id, 'output')).toMatchObject({ kind: 'content', text: 'ORIGINAL' })

    core.resize(120, 140, 8, 16)
    core.write('\x1b[2;1HREPLACED\x1b[140;1H\r\n\r\n\r\n')
    expect.soft(index.summaries()[0].reliable).toBe(false)
    expect(index.read(id, 'output')).toEqual({ kind: 'unavailable' })
    index.dispose()
  })

  it('rejects unfinished output after the shell state becomes unknown', () => {
    const core = createCore()
    const index = new TerminalBlockIndex(core, 'unfinished')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    index.boundary({ kind: 'program', revision: 2, command: 'lines' })
    core.write('running')
    const { id } = index.summaries()[0]
    expect(index.read(id, 'output')).toMatchObject({ kind: 'content', text: 'running' })
    index.boundary({ kind: 'unknown' })
    expect(index.read(id, 'output')).toEqual({ kind: 'unavailable' })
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
