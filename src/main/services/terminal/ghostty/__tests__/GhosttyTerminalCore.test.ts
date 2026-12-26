import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { decodeTerminalRows, encodeTerminalRows } from '@shared/utils/terminalFrame'

import manifest from '../../../../../../resources/terminal/ghostty/manifest.json'
import { TerminalBlockIndex } from '../../utilityEntries/TerminalBlockIndex'
import { TerminalSearch } from '../../utilityEntries/TerminalSearch'
import { GhosttyRuntime, type GhosttyRuntimeOptions } from '../GhosttyRuntime'
import {
  GHOSTTY_CELL_WIDE,
  GhosttySearchCapacityError,
  GhosttyTerminalCore,
  type GhosttySnapshot
} from '../GhosttyTerminalCore'

let assets: GhosttyRuntimeOptions
let runtime: GhosttyRuntime
const terminals: GhosttyTerminalCore[] = []
const theme = {
  foreground: { r: 255, g: 255, b: 255 },
  background: { r: 0, g: 0, b: 0 },
  cursor: { r: 255, g: 255, b: 255 }
}
const arrowUp = { key: 78, mods: 0, consumedMods: 0, composing: false, unshiftedCodepoint: 0, text: '', repeat: false }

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

function terminal(onPtyData: (data: string) => void = () => {}, owner = runtime) {
  const core = GhosttyTerminalCore.create({
    runtime: owner,
    cols: 20,
    rows: 4,
    cellWidth: 8,
    cellHeight: 16,
    scrollbackBytes: 8 * 1024 * 1024,
    theme,
    onPtyData
  })
  terminals.push(core)
  return core
}

function rowText(screen: GhosttySnapshot, row: number) {
  return screen.rowData[row].text
}

describe('headless Ghostty engine', () => {
  it('retains the first and last output rows in unlimited history across resize', () => {
    const core = GhosttyTerminalCore.create({
      runtime,
      cols: 160,
      rows: 24,
      cellWidth: 8,
      cellHeight: 16,
      scrollbackBytes: 'unlimited',
      theme,
      onPtyData: () => {}
    })
    terminals.push(core)
    core.write(Array.from({ length: 12000 }, (_, n) => `LINE_${String(n).padStart(5, '0')} output\r\n`).join(''))
    core.scroll(-20000)
    expect(core.snapshot().rowData[0].text).toBe('LINE_00000 output')
    core.resize(240, 30, 8, 16)
    core.scroll(-20000)
    expect(core.snapshot().rowData[0].text).toBe('LINE_00000 output')
    core.scrollToBottom()
    expect(core.snapshot().rowData.some((row) => row.text === 'LINE_11999 output')).toBe(true)
  })

  it.each(['\x1b[H\x1b[2J', '\x1b[H\x1b[2J\x1b[3J', '\x1bc'])(
    'retires erased command blocks after clear without reusing their cells for the next command (%j)',
    (clear) => {
      const core = terminal()
      core.resize(80, 12, 8, 16)
      const index = new TerminalBlockIndex(core, 'clear')
      index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
      core.write('❯ pwd\r\n')
      index.boundary({ kind: 'program', revision: 2, command: 'pwd' })
      core.write('/tmp\r\n')
      index.written()
      index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
      core.write('❯ true\r\n')
      index.boundary({ kind: 'program', revision: 4, command: 'true' })
      index.boundary({ kind: 'prompt', revision: 5, exitCode: 0, cwd: '/tmp' })
      const previous = index.summaries()
      expect(previous.map((block) => block.command)).toEqual(['pwd', 'true'])
      core.write('❯ clear\r\n')
      index.boundary({ kind: 'program', revision: 6, command: 'clear' })
      for (const byte of clear) {
        core.write(byte)
        index.written()
        index.summaries()
      }
      index.boundary({ kind: 'prompt', revision: 7, exitCode: 0, cwd: '/tmp' })
      core.write('❯ ')
      expect(index.summaries()).toEqual([])
      for (const block of previous) expect(index.read(block.id, 'block')).toEqual({ kind: 'unavailable' })
      core.write('pwd\r\n')
      index.boundary({ kind: 'program', revision: 8, command: 'pwd' })
      core.write('/tmp\r\n')
      index.written()
      index.boundary({ kind: 'prompt', revision: 9, exitCode: 0, cwd: '/tmp' })
      expect(index.summaries()).toHaveLength(1)
      expect(index.read(index.summaries()[0].id, 'output')).toMatchObject({ kind: 'content', text: '/tmp' })
      index.dispose()
    }
  )

  it('keeps retained history blocks when only the visible screen is erased', () => {
    const core = terminal()
    const index = new TerminalBlockIndex(core, 'history')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('❯ history\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'history' })
    core.write(Array.from({ length: 12 }, (_, n) => `line-${n}\r\n`).join(''))
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    const previous = index.summaries()[0]
    core.write('❯ wipe-screen\r\n')
    index.boundary({ kind: 'program', revision: 4, command: 'wipe-screen' })
    core.write('\x1b[H\x1b[2J')
    index.written()
    index.boundary({ kind: 'prompt', revision: 5, exitCode: 0, cwd: '/tmp' })
    const remaining = index.summaries()
    expect(remaining.map((block) => block.id)).toEqual([previous.id])
    expect(index.read(previous.id, 'command')).toMatchObject({ kind: 'content', text: 'history' })
    index.dispose()
  })

  it('retires blocks whose command and output were pruned by repeated prompt-aware clears', () => {
    const core = terminal()
    const index = new TerminalBlockIndex(core, 'prompt-clear')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('\x1b]133;A\x07❯ \x1b]133;B\x07')
    const removed: string[] = []
    for (let attempt = 0; attempt < 3; attempt++) {
      core.write('clear\r\n\x1b]133;C\x07')
      index.boundary({ kind: 'program', revision: 2 + attempt * 2, command: 'clear' })
      const current = index.summaries().find((block) => block.status === 'running')!
      core.write('\x1b[3J\x1b[H\x1b[2J\x1b]133;D;0\x07')
      index.written()
      expect(index.summaries()).toContainEqual(expect.objectContaining({ id: current.id, status: 'running' }))
      index.boundary({ kind: 'prompt', revision: 3 + attempt * 2, exitCode: 0, cwd: '/tmp' })
      core.write('\x1b]133;A\x07❯ \x1b]133;B\x07')
      expect(index.summaries()).toEqual([])
      removed.push(current.id)
      for (const id of removed) expect(index.read(id, 'block')).toEqual({ kind: 'unavailable' })
      expect(core.snapshot().rowData[0].text).toBe('❯')
      expect(core.scrollbarState()?.total).toBe(4)
    }
    index.dispose()
  })

  it('keeps readable partial output after history pruning removes its command and output-start anchors', () => {
    const core = terminal()
    const index = new TerminalBlockIndex(core, 'partial-history')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('❯ lines\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'lines' })
    core.write(Array.from({ length: 10 }, (_, n) => `line-${n}\r\n`).join(''))
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    const previous = index.summaries()[0]
    core.write('\x1b[3J')
    index.written()
    expect(index.summaries()).toContainEqual(expect.objectContaining({ id: previous.id, prompt: null, output: null }))
    const read = index.read(previous.id, 'output')
    expect(read.kind).toBe('content')
    if (read.kind !== 'content') throw new Error('Retained output became unavailable')
    expect(read.partial).toContain('history')
    expect(read.text).toContain('line-9')
    expect(read.text).not.toContain('line-0')
    index.dispose()
  })

  it('retires erased commands at the shell boundary even if identical text reuses their cells before a view reads', () => {
    const core = terminal()
    const index = new TerminalBlockIndex(core, 'reuse')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('❯ true\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'true' })
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    const previous = index.summaries()[0]
    core.write('❯ wipe-screen\r\n')
    index.boundary({ kind: 'program', revision: 4, command: 'wipe-screen' })
    core.write('\x1b[H\x1b[2J')
    index.written()
    index.boundary({ kind: 'prompt', revision: 5, exitCode: 0, cwd: '/tmp' })
    core.write('❯ true\r\n')
    index.boundary({ kind: 'program', revision: 6, command: 'true' })
    index.boundary({ kind: 'prompt', revision: 7, exitCode: 0, cwd: '/tmp' })
    const remaining = index.summaries()
    expect(remaining).toHaveLength(1)
    expect(remaining[0].id).not.toBe(previous.id)
    expect(remaining[0].command).toBe('true')
    expect(index.read(previous.id, 'command')).toEqual({ kind: 'unavailable' })
    index.dispose()
  })

  it('measures command duration with a monotonic clock and drops timing when completion is unknown', () => {
    const core = terminal()
    const index = new TerminalBlockIndex(core, 'duration')
    const monotonic = vi.spyOn(performance, 'now').mockReturnValue(100)
    const wall = vi.spyOn(Date, 'now').mockReturnValue(1700000000000)
    try {
      index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
      core.write('❯ run\r\n')
      index.boundary({ kind: 'program', revision: 2, command: 'run' })
      expect(index.summaries()[0].timing).toEqual({ kind: 'running', startedAt: 1700000000000 })
      monotonic.mockReturnValue(825)
      wall.mockReturnValue(1699999940000)
      core.write('done\r\n')
      index.written()
      index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
      expect(index.summaries()[0].timing).toEqual({ kind: 'completed', durationMs: 725 })
      monotonic.mockReturnValue(30000)
      expect(index.summaries()[0].timing).toEqual({ kind: 'completed', durationMs: 725 })
      core.write('❯ interrupted\r\n')
      index.boundary({ kind: 'program', revision: 4, command: 'interrupted' })
      index.boundary({ kind: 'unknown' })
      expect(index.summaries().at(-1)).toMatchObject({ status: 'unknown', timing: null })
    } finally {
      index.dispose()
      monotonic.mockRestore()
      wall.mockRestore()
    }
  })

  it.each(['terminal', 'block'] as const)('orders %s matches from top to bottom and left to right', (scope) => {
    const core = terminal()
    core.resize(80, 8, 8, 16)
    const index = new TerminalBlockIndex(core, 'reading-order')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('❯ run\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'run' })
    core.write('needle needle\r\nneedle\r\n')
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    const query = new TerminalSearch(
      'reading-order-query',
      1,
      scope === 'terminal' ? { kind: 'terminal' } : { kind: 'block', blockId: index.summaries()[0].id },
      'needle',
      core,
      index
    )
    try {
      let result = query.step(core.revision)
      for (let n = 0; n < 30 && result.status === 'searching'; n++) result = query.step(core.revision)
      expect(result.status).toBe('caught-up')
      expect(result.count).toBe(3)
      const navigate = (direction: 'next' | 'previous') => {
        const next = query.navigate(result.resultRevision, direction, core.revision)
        if (!next) throw new Error('Search navigation lost its unchanged result revision')
        result = next
        return result.selected
      }
      for (const [position, point] of [
        { x: 0, y: 1 },
        { x: 7, y: 1 },
        { x: 0, y: 2 }
      ].entries()) {
        expect(position === 0 ? result.selected : navigate('next')).toMatchObject({
          index: position,
          range: { start: point }
        })
        result = query.step(core.revision)
        expect(result.selected).toMatchObject({ index: position, range: { start: point } })
      }
      expect(navigate('next')).toMatchObject({ index: 0, range: { start: { x: 0, y: 1 } } })
      expect(navigate('previous')).toMatchObject({ index: 2, range: { start: { x: 0, y: 2 } } })
    } finally {
      query.close()
      index.dispose()
    }
  })

  it('finishes native history search through bounded Host turns without relying on a view to feed it', () => {
    const core = terminal()
    core.write(Array.from({ length: 5000 }, (_, n) => `row ${n} find\r\n`).join(''))
    const index = new TerminalBlockIndex(core, 'scheduled')
    const query = new TerminalSearch('scheduled-query', 1, { kind: 'terminal' }, 'find', core, index)
    let result = query.step(core.revision)
    for (let n = 0; n < 200 && result.status === 'searching'; n++) result = query.step(core.revision)
    expect(result).toMatchObject({ status: 'caught-up', count: 5000, selected: { index: 0 } })
    query.close()
    index.dispose()
  })
  it('does not expose a disclosure for ANSI-only output that moves the cursor through blank rows', () => {
    const core = terminal()
    const index = new TerminalBlockIndex(core, 'empty')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('❯ true\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'true' })
    core.write('\x1b[2B')
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    expect(index.summaries()[0]).toMatchObject({ outputEmpty: true, status: 'completed' })
    index.dispose()
  })
  const alignedOutput = `ABC${' '.repeat(77)}ZZZ`
  it.each([
    { scenario: 'aligned', cols: 80, output: alignedOutput, padding: 3, needle: 'ZZZ', x: 0, y: 2 },
    { scenario: 'aligned', cols: 100, output: alignedOutput, padding: 3, needle: 'ZZZ', x: 80, y: 1 },
    { scenario: 'padding-only wrap', cols: 80, output: 'ABC', padding: 78, needle: 'ABC', x: 0, y: 1 }
  ])('highlights $scenario block output at $cols columns', ({ cols, output, padding, needle, x, y }) => {
    const core = terminal()
    core.resize(cols, 8, 8, 16)
    const index = new TerminalBlockIndex(core, 'aligned-output')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('❯ run\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'run' })
    core.write(`${output}${' '.repeat(padding)}\r\n`)
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    const blockId = index.summaries()[0].id
    const query = new TerminalSearch('aligned-output-query', 1, { kind: 'block', blockId }, needle, core, index)
    try {
      expect(index.read(blockId, 'output')).toMatchObject({ kind: 'content', text: output })
      const range = { start: { x, y }, end: { x: x + needle.length - 1, y } }
      expect(query.step(core.revision)).toMatchObject({
        status: 'caught-up',
        count: 1,
        selected: { index: 0, range },
        matches: [range],
        highlightsLimited: false
      })
    } finally {
      query.close()
      index.dispose()
    }
  })

  it('refreshes block search geometry after reflow and refuses navigation using its old result revision', () => {
    const core = terminal()
    core.resize(80, 10, 8, 16)
    const index = new TerminalBlockIndex(core, 'reflow')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('❯ run\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'run' })
    core.write('prefix 中文🙂1234567890 tail\r\n')
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    const block = index.summaries()[0]
    const query = new TerminalSearch('reflow-query', 1, { kind: 'block', blockId: block.id }, '中文🙂', core, index)
    const before = { ...query.step(core.revision) }
    expect(before.count).toBe(1)
    expect(before.matches).toHaveLength(1)
    core.resize(10, 10, 8, 16)
    expect(query.navigate(before.resultRevision, 'next', core.revision)).toBeNull()
    const after = query.step(core.revision)
    expect(after.count).toBe(1)
    expect(after.matches[0].end.y).toBeGreaterThan(before.matches[0].end.y)
    expect(query.navigate(after.resultRevision, 'next', core.revision)?.selected?.range).toEqual(after.matches[0])
    query.close()
    index.dispose()
  })

  it('searches the displayed command with exact cell mappings without searching prompts or attachment metadata', () => {
    const core = terminal()
    core.resize(80, 12, 8, 16)
    const index = new TerminalBlockIndex(core, 'command-search')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/repeat-metadata-only' })
    const prompt = 'repeat prompt-only> '
    core.write(`\x1b]133;A\x07${prompt}\x1b]133;B\x07repeat 4 print -r -- BLOCK_BETA\r\n\x1b]133;C\x07`)
    index.boundary({ kind: 'program', revision: 2, command: 'repeat 4 print -r -- BLOCK_BETA' })
    core.write('BLOCK_BETA\r\n'.repeat(4))
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/repeat-metadata-only' })
    const block = index.summaries()[0]
    for (const [n, needle] of [
      'repeat',
      'metadata-only',
      'prompt-only',
      'completed',
      'commandAvailable',
      'BLOCK_BETA'
    ].entries()) {
      const query = new TerminalSearch(`command-${n}`, 1, { kind: 'block', blockId: block.id }, needle, core, index)
      try {
        const result = query.step(core.revision)
        expect(result.partial).toBe(false)
        expect(result.highlightsLimited, needle).toBe(false)
        expect(result.count).toBe(needle === 'repeat' ? 1 : needle === 'BLOCK_BETA' ? 5 : 0)
        if (needle === 'repeat') {
          const match = query.navigate(result.resultRevision, 'next', core.revision)?.selected
          expect(match).toEqual({
            index: 0,
            range: { start: { x: prompt.length, y: 0 }, end: { x: prompt.length + needle.length - 1, y: 0 } }
          })
        }
      } finally {
        query.close()
      }
    }
    const copy = index.read(block.id, 'block')
    expect(copy.kind === 'content' && copy.text).toContain('"cwd":"/repeat-metadata-only"')
    index.dispose()
  })

  it('maps Unicode command text through wrapping and reflow while excluding continuation prompts', () => {
    const core = terminal()
    core.resize(18, 12, 8, 16)
    const index = new TerminalBlockIndex(core, 'command-reflow')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('\x1b]133;A\x07$ \x1b]133;B\x07printf "中文🙂alpha\r\n')
    core.write('\x1b]133;P;k=c\x07continuation> \x1b]133;B\x07second"\r\n\x1b]133;C\x07')
    index.boundary({ kind: 'program', revision: 2, command: 'printf "中文🙂alpha\nsecond"' })
    core.write('done\r\n')
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    const block = index.summaries()[0]
    const query = new TerminalSearch(
      'command-reflow-query',
      1,
      { kind: 'block', blockId: block.id },
      '中文🙂alpha',
      core,
      index
    )
    try {
      const before = { ...query.step(core.revision) }
      expect(before.count).toBe(1)
      expect(before.highlightsLimited).toBe(false)
      expect(core.formatRange(before.matches[0].start, before.matches[0].end, 1024)).toBe('中文🙂alpha')
      core.resize(10, 12, 8, 16)
      expect(query.navigate(before.resultRevision, 'next', core.revision)).toBeNull()
      const after = query.step(core.revision)
      expect(after.count).toBe(1)
      expect(after.highlightsLimited).toBe(false)
      expect(after.matches[0]).not.toEqual(before.matches[0])
      expect(core.formatRange(after.matches[0].start, after.matches[0].end, 1024)).toBe('中文🙂alpha')
      const continuation = new TerminalSearch(
        'command-continuation',
        1,
        { kind: 'block', blockId: block.id },
        'continuation',
        core,
        index
      )
      try {
        expect(continuation.step(core.revision).count).toBe(0)
      } finally {
        continuation.close()
      }
    } finally {
      query.close()
      index.dispose()
    }
  })

  it('maps both columns of wide command/output cells even when submitted-command metadata is unavailable', () => {
    const core = terminal()
    core.resize(40, 8, 8, 16)
    const index = new TerminalBlockIndex(core, 'semantic-command')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('\x1b]133;A\x07$ \x1b]133;B\x07printf "🙂"\r\n\x1b]133;C\x07')
    index.boundary({ kind: 'program', revision: 2 })
    core.write('🙂\r\n')
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    const block = index.summaries()[0]
    const query = new TerminalSearch(
      'semantic-command-query',
      1,
      { kind: 'block', blockId: block.id },
      '🙂',
      core,
      index
    )
    try {
      const result = query.step(core.revision)
      expect(result).toMatchObject({ count: 2, partial: false, highlightsLimited: false })
      expect(result.matches).toEqual([
        { start: { x: 10, y: 0 }, end: { x: 11, y: 0 } },
        { start: { x: 0, y: 1 }, end: { x: 1, y: 1 } }
      ])
      expect(index.read(block.id, 'command')).toEqual({ kind: 'unavailable' })
    } finally {
      query.close()
      index.dispose()
    }
  })

  it.each([8192, 8193])(
    'bounds %i bytes of displayed command text without charging its execution newline',
    (length) => {
      const core = terminal()
      core.resize(256, 48, 8, 16)
      const index = new TerminalBlockIndex(core, 'command-budget')
      const command = 'x'.repeat(length)
      index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
      core.write(`\x1b]133;A\x07$ \x1b]133;B\x07${command}\r\n\x1b]133;C\x07`)
      index.boundary({ kind: 'program', revision: 2 })
      index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
      try {
        const snapshot = index.searchSnapshot(index.summaries()[0].id)
        expect(snapshot.kind).toBe('content')
        if (snapshot.kind !== 'content') throw new Error('Command snapshot unavailable')
        expect(snapshot.text).toBe(`${'x'.repeat(Math.min(length, 8192))}\n`)
        expect(snapshot.partial).toEqual(length > 8192 ? ['size'] : [])
      } finally {
        index.dispose()
      }
    }
  )
  it('returns an explicit bounded suffix for large blocks and preserves complete command metadata', () => {
    const core = terminal()
    const index = new TerminalBlockIndex(core, 'large')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('❯ large\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'large' })
    for (let n = 0; n < 2000; n++) core.write(`row-${n}: ${'中文🙂'.repeat(12)}\r\n`)
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    const block = index.summaries()[0]
    const read = index.read(block.id, 'block')
    expect(read.kind).toBe('content')
    if (read.kind !== 'content') throw new Error('No captured output')
    expect(read.partial).toContain('size')
    expect(read.text).toContain('"partial":["size"]')
    expect(read.text).toContain('\nlarge\n')
    expect(read.text).toContain('row-1999:')
    expect(read.text).not.toContain('row-0:')
    expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThanOrEqual(60 * 1024)
    expect(read.text).not.toContain('\ufffd')
    index.dispose()
  })

  it('retires old metadata at its byte budget without losing the active or newest command', () => {
    const core = terminal()
    const index = new TerminalBlockIndex(core, 'metadata')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    let first = ''
    for (let n = 0; n < 270; n++) {
      core.write('❯ run\r\n')
      index.boundary({ kind: 'program', revision: n * 2 + 2, command: `${n}:` + 'x'.repeat(8000) })
      if (n === 0) first = index.summaries()[0].id
      core.write('done\r\n')
      index.written()
      index.boundary({ kind: 'prompt', revision: n * 2 + 3, exitCode: 0, cwd: '/tmp' })
    }
    const blocks = index.summaries()
    expect(blocks.length).toBeLessThan(256)
    expect(Buffer.byteLength(JSON.stringify(blocks))).toBeLessThanOrEqual(256 * 1024)
    expect(blocks.at(-1)?.command).toMatch(/^269:/)
    expect(index.read(first, 'block')).toEqual({ kind: 'unavailable' })
    index.dispose()
  })

  it('releases block query capacity on close so a failed allocation cannot damage execution', () => {
    const core = terminal()
    const index = new TerminalBlockIndex(core, 'queries')
    const queries = Array.from(
      { length: 33 },
      (_, n) => new TerminalSearch(`block-${n}`, 1, { kind: 'block', blockId: 'missing' }, 'find', core, index)
    )
    expect(queries.at(-1)?.projection.status).toBe('capacity')
    for (const query of queries) query.close()
    const next = new TerminalSearch('reused', 2, { kind: 'block', blockId: 'missing' }, 'find', core, index)
    expect(next.projection.status).toBe('searching')
    next.close()
    core.write('usable')
    expect(rowText(core.snapshot(), 0)).toBe('usable')
    index.dispose()
  })
  it('keeps immutable command/output ranges across scrolling and reflow, and invalidates overwritten regions', () => {
    const core = terminal()
    core.resize(80, 10, 8, 16)
    const index = new TerminalBlockIndex(core, 'resource')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('❯ printf test\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'printf test' })
    core.write('中文🙂\r\nsecond\r\n')
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    core.write('❯ ')
    const [block] = index.summaries()
    expect(block).toMatchObject({ command: 'printf test', status: 'completed', reliable: true })
    expect(index.read(block.id, 'output')).toMatchObject({ kind: 'content', text: '中文🙂\nsecond' })
    core.resize(10, 10, 8, 16)
    expect(index.read(block.id, 'output')).toMatchObject({ kind: 'content', text: '中文🙂\nsecond' })
    core.write('\x1b[3;1HREPLACED')
    expect(index.summaries()[0].reliable).toBe(false)
    expect(index.read(block.id, 'output')).toEqual({ kind: 'unavailable' })
    expect(index.read(block.id, 'command')).toMatchObject({ kind: 'content', text: 'printf test' })
    index.dispose()
  })

  it('refuses an exact expired block revision and keeps normal selections while formatting offscreen output', () => {
    const core = terminal()
    const index = new TerminalBlockIndex(core, 'resource')
    index.boundary({ kind: 'prompt', revision: 1, exitCode: 0, cwd: '/tmp' })
    core.write('❯ run\r\n')
    index.boundary({ kind: 'program', revision: 2, command: 'run' })
    for (let i = 0; i < 30; i++) core.write(`line ${i}\r\n`)
    index.written()
    index.boundary({ kind: 'prompt', revision: 3, exitCode: 0, cwd: '/tmp' })
    core.write('❯ ')
    const block = index.summaries()[0]
    core.setSelection({ x: 0, y: 0 }, { x: 3, y: 0 })
    const selected = core.selectionText()
    expect(index.read(block.id, 'output')).toMatchObject({ kind: 'content' })
    expect(core.selectionText()).toBe(selected)
    expect(index.read(block.id, 'output', block.contentRevision - 1)).toEqual({ kind: 'stale' })
    index.dispose()
  })

  it('encodes printable UTF-8 keys and an IME commit using the current string ABI', () => {
    const core = terminal()
    const event = {
      key: 20,
      mods: 0,
      consumedMods: 0,
      composing: false,
      unshiftedCodepoint: 97,
      text: 'a',
      repeat: false
    }
    expect(core.encodeKey(event)).toBe('a')
    expect(core.encodeKey({ ...event, key: 0, text: '中文🙂', unshiftedCodepoint: 0 })).toBe('中文🙂')
    expect(core.encodeKey({ ...event, key: 0, text: 'echo hello', unshiftedCodepoint: 0 })).toBe('echo hello')
    expect(core.encodeKey(arrowUp)).toBe('\x1b[A')
    expect(core.encodePaste('中文🙂')).toBe('中文🙂')
  })

  it.each([
    'ghostty_grid_ref_cell',
    'ghostty_cell_get',
    'ghostty_search_tick',
    'ghostty_search_select_next',
    'ghostty_search_select_prev'
  ])('rejects a missing %s before creating a terminal', async (name) => {
    const wasm = Buffer.from(assets.wasm)
    const offset = wasm.indexOf(Buffer.from(name))
    expect(offset).toBeGreaterThan(0)
    wasm[offset] = 120
    await expect(GhosttyRuntime.create({ ...assets, wasm: Uint8Array.from(wasm) })).rejects.toThrow(name)
  })

  function finishSearch(core: GhosttyTerminalCore) {
    let result = core.advanceSearch('find', true)
    for (let step = 0; result.status !== 'complete' && step < 100; step++)
      result = core.advanceSearch('find', result.status === 'feed-required')
    expect(result.status).toBe('complete')
    return result
  }

  it.each([12110, 12500])('keeps navigation available across feeds with %i dense matches', (count) => {
    const core = terminal()
    core.resize(80, 24, 8, 16)
    core.write('a'.repeat(count))
    core.openSearch('find', 'a')
    expect(finishSearch(core)).toMatchObject({ count, highlightsLimited: true })
    expect(core.navigateSearch('find', 'next').selected?.index).toBe(0)
    expect(core.navigateSearch('find', 'next').selected?.index).toBe(1)
  })

  it.each([
    ['alternate origin', '\x1b[?1049h\x1b[Ha', 'a', 0, 0],
    ['wide glyph', '1中2', '中', 1, 2]
  ] as const)('counts and selects the full %s match', (_, text, needle, start, end) => {
    const core = terminal()
    core.write(text)
    core.openSearch('find', needle)
    const range = { start: { x: start, y: 0 }, end: { x: end, y: 0 } }
    expect(finishSearch(core)).toMatchObject({ count: 1, matches: [range] })
    expect(core.navigateSearch('find', 'next').selected).toEqual({ index: 0, range })
  })

  it('counts and navigates a literal split across the active and history pages', () => {
    const core = terminal()
    core.resize(80, 24, 8, 16)
    core.write('row\r\n'.repeat(572) + 'x'.repeat(79) + 'ab' + 'x'.repeat(2159))
    core.openSearch('find', 'ab')
    expect(finishSearch(core).count).toBe(1)
    for (const direction of ['next', 'previous'] as const) {
      expect(core.navigateSearch('find', direction).selected).toEqual({
        index: 0,
        range: { start: { x: 79, y: 572 }, end: { x: 0, y: 573 } }
      })
    }
  })

  it('counts and visits a wrapped overlap match only once', () => {
    const core = terminal()
    core.resize(80, 24, 8, 16)
    core.write('hit' + 'x'.repeat(47997))
    core.openSearch('find', 'hit')
    expect(finishSearch(core).count).toBe(1)
    for (const direction of ['next', 'next', 'previous'] as const) {
      expect(core.navigateSearch('find', direction).selected).toEqual({
        index: 0,
        range: { start: { x: 0, y: 0 }, end: { x: 2, y: 0 } }
      })
    }
  })

  it('keeps the count and selection when viewport highlights exceed the query budget', () => {
    const core = terminal()
    core.resize(80, 24, 8, 16)
    // Allow for the Host's 64 KiB pin reservation while keeping only the highlight copy over budget.
    core.write('a'.repeat(22000) + '\r\n' + 'x\r\n'.repeat(600))
    core.openSearch('find', 'a')
    expect(finishSearch(core).count).toBe(22000)
    const selected = core.navigateSearch('find', 'next').selected
    expect(selected).not.toBeNull()
    core.write('a'.repeat(1600))
    expect(finishSearch(core)).toMatchObject({
      count: 23600,
      highlightsLimited: true,
      matches: [],
      selected: { range: selected?.range }
    })
  })

  it('only highlights matches that intersect the viewport after scrolling', () => {
    const core = terminal()
    core.write('hit\r\n' + 'row\r\n'.repeat(6) + 'hit')
    core.openSearch('find', 'hit')
    expect(finishSearch(core)).toMatchObject({ count: 2, matches: [{ start: { y: 7 } }] })
    core.scroll(-4)
    expect(finishSearch(core)).toMatchObject({ count: 2, matches: [{ start: { y: 0 } }] })
  })

  it('searches retained history incrementally without changing viewport or interactive selection', () => {
    const core = terminal()
    core.write('first ERROR\r\nsecond\r\nthird error\r\nfourth\r\nfifth')
    core.setSelection({ x: 0, y: 0 }, { x: 5, y: 0 })
    const selection = core.selectionText()
    const before = core.scrollbarState()
    core.openSearch('find', 'error')
    let result = core.advanceSearch('find', true)
    for (let step = 0; result.status !== 'complete' && step < 30; step++)
      result = core.advanceSearch('find', result.status === 'feed-required')
    expect(result).toMatchObject({ status: 'complete', count: 2 })
    const newest = core.navigateSearch('find', 'next')
    const oldest = core.navigateSearch('find', 'next')
    expect(newest.selected?.index).toBe(0)
    expect(oldest.selected?.index).toBe(1)
    expect(newest.selected?.range.start.y).toBeGreaterThan(oldest.selected?.range.start.y ?? -1)
    expect(core.selectionText()).toBe(selection)
    expect(core.scrollbarState()).toEqual(before)
    core.write('\r\nnew ERROR')
    result = core.advanceSearch('find', true)
    for (let step = 0; result.status !== 'complete' && step < 30; step++)
      result = core.advanceSearch('find', result.status === 'feed-required')
    expect(result).toMatchObject({ status: 'complete', count: 3 })
    core.closeSearch('find')
    core.closeSearch('find')
  })

  it('restores highlights once another query releases shared runtime capacity', () => {
    const core = terminal()
    core.write('a'.repeat(60))
    core.openSearch('find', 'a')
    expect(finishSearch(core).matches).toHaveLength(60)
    const selected = core.navigateSearch('find', 'next').selected
    const sibling = runtime.createBudget(16 * 1024 * 1024)
    try {
      runtime.allocBudget(sibling, runtime.remainingBudget(sibling) - 256)
      expect(core.advanceSearch('find', false)).toMatchObject({
        count: 60,
        selected,
        matches: [],
        highlightsLimited: true
      })
    } finally {
      runtime.releaseBudget(sibling)
    }
    expect(core.advanceSearch('find', false).matches).toHaveLength(60)
  })

  it('recovers from native search budget exhaustion without losing either terminal', () => {
    const core = terminal()
    const sibling = terminal()
    core.write('a'.repeat(300_000))
    expect(() => {
      core.openSearch('limited', 'a', 64 * 1024)
      for (let step = 0; step < 1000; step++) core.advanceSearch('limited', true)
    }).toThrow(GhosttySearchCapacityError)
    sibling.write('sibling remains usable')
    expect(
      sibling
        .snapshot()
        .rowData.map((row) => row.text)
        .join('')
    ).toContain('sibling remains usable')
    core.write('\r\nrecovered')
    expect(
      core
        .snapshot()
        .rowData.map((row) => row.text)
        .join('\n')
    ).toContain('recovered')
    core.openSearch('fresh', 'recovered')
    expect(core.advanceSearch('fresh', true).count).toBe(1)
  })

  it('frees a searched core without invalidating its sibling search', () => {
    const first = terminal()
    const second = terminal()
    first.write('one')
    second.write('two')
    first.openSearch('one', 'one')
    second.openSearch('two', 'two')
    first.advanceSearch('one', true)
    first.dispose()
    expect(second.advanceSearch('two', true).count).toBe(1)
    second.write('\r\ntwo')
    expect(second.advanceSearch('two', true).count).toBe(2)
  })

  it('bounds aggregate search allocations and makes released capacity reusable', () => {
    const budgets = Array.from({ length: 4 }, () => runtime.createBudget(4 * 1024 * 1024))
    const last = runtime.createBudget(4 * 1024 * 1024)
    try {
      for (const budget of budgets) runtime.allocBudget(budget, 3 * 1024 * 1024)
      expect(() => runtime.allocBudget(last, 4 * 1024 * 1024 - last.size)).toThrow(GhosttySearchCapacityError)
    } finally {
      for (const budget of [...budgets, last]) runtime.releaseBudget(budget)
    }
    const recovered = runtime.createBudget(4 * 1024 * 1024)
    try {
      const pointer = runtime.allocBudget(recovered, 3 * 1024 * 1024)
      runtime.bytes(pointer, 3)[0] = 42
      expect(runtime.bytes(pointer, 3)[0]).toBe(42)
    } finally {
      runtime.releaseBudget(recovered)
    }
  })

  it('keeps screen search results separate and refreshes coordinates after reflow', () => {
    const core = terminal()
    core.write('primary match')
    core.openSearch('screens', 'match')
    expect(core.advanceSearch('screens', true).count).toBe(1)
    core.write('\x1b[?1049h\x1b[HALT match match')
    expect(core.advanceSearch('screens', true).count).toBe(2)
    core.write('\x1b[?1049l')
    expect(core.advanceSearch('screens', true).count).toBe(1)
    core.resize(8, 4, 8, 16)
    const refreshed = core.advanceSearch('screens', true)
    expect(refreshed.count).toBe(1)
    const selected = core.navigateSearch('screens', 'next').selected
    expect(selected?.range).toEqual({ start: { x: 0, y: 1 }, end: { x: 4, y: 1 } })
  })

  it('loads the pinned assets and rejects an ABI source revision mismatch', async () => {
    expect(createHash('sha256').update(assets.wasm).digest('hex')).toBe(manifest.sha256['ghostty-vt.wasm'])
    expect(createHash('sha256').update(assets.writePtyWasm).digest('hex')).toBe(
      manifest.sha256['ghostty-write-pty.wasm']
    )
    await expect(GhosttyRuntime.create({ ...assets, revision: 'wrong-revision' })).rejects.toThrow('revision mismatch')
  })

  it('parses split UTF-8 and VT sequences into Unicode cells and styles without DOM', () => {
    const core = terminal()
    const bytes = new TextEncoder().encode('A世界e\u0301')
    core.write(bytes.subarray(0, 3))
    core.write(bytes.subarray(3))
    core.write('\r\n\x1b[')
    core.write('1;38;2;10;20;30mB\x1b[0m')
    const screen = core.snapshot()
    expect(rowText(screen, 0)).toBe('A世界e\u0301')
    expect(screen.rowData[0].cells.filter((cell) => cell.wide === GHOSTTY_CELL_WIDE.spacerTail)).toHaveLength(2)
    expect(screen.rowData[1].cells[0]).toMatchObject({ text: 'B', bold: true, foreground: { r: 10, g: 20, b: 30 } })
  })

  it('answers terminal queries immediately and routes replies only to their owning terminal', () => {
    const firstReplies: string[] = []
    const secondReplies: string[] = []
    const first = terminal((data) => firstReplies.push(data))
    const second = terminal((data) => secondReplies.push(data))
    first.write('hello\r\n世界\x1b[6n')
    second.write('\x1b[5n')
    expect(firstReplies).toEqual(['\x1b[2;5R'])
    expect(secondReplies).toEqual(['\x1b[0n'])
    first.dispose()
    second.write('\x1b[6n')
    expect(secondReplies).toEqual(['\x1b[0n', '\x1b[1;1R'])
    expect(() => first.write('stale')).toThrow('disposed')
  })

  it('encodes keys and paste using current terminal modes', () => {
    const core = terminal()
    expect(core.encodeKey(arrowUp)).toBe('\x1b[A')
    expect(core.encodePaste('中文\nx')).toBe('中文\rx')
    core.write('\x1b[?1h\x1b[?2004h')
    expect(core.encodeKey(arrowUp)).toBe('\x1bOA')
    expect(core.encodePaste('中文\nx')).toBe('\x1b[200~中文\nx\x1b[201~')
  })

  it('updates cursor defaults live and restores them after an application resets its cursor', () => {
    const core = terminal()
    expect(core.snapshot()).toMatchObject({ cursorStyle: 1, cursorBlinking: true })
    core.setTheme({ ...theme, cursorStyle: 'bar', cursorBlink: false })
    expect(core.snapshot()).toMatchObject({ cursorStyle: 0, cursorBlinking: false })
    core.write('\x1b[3 q')
    expect(core.snapshot()).toMatchObject({ cursorStyle: 2, cursorBlinking: true })
    core.setTheme({ ...theme, cursorStyle: 'block', cursorBlink: false })
    expect(core.snapshot()).toMatchObject({ cursorStyle: 2, cursorBlinking: true })
    core.write('\x1b[0 q')
    expect(core.snapshot()).toMatchObject({ cursorStyle: 1, cursorBlinking: false })
    core.setTheme({ ...theme, cursorStyle: 'underline', cursorBlink: true })
    expect(core.snapshot()).toMatchObject({ cursorStyle: 2, cursorBlinking: true })
    core.write('\x1b[?12l')
    expect(core.snapshot()).toMatchObject({ cursorStyle: 2, cursorBlinking: false })
  })

  it('preserves the primary screen across alternate-screen programs and resizing', () => {
    const core = terminal()
    core.write('primary\x1b[?1049h\x1b[HALT')
    expect(core.isAlternateScreen()).toBe(true)
    expect(rowText(core.snapshot(), 0)).toBe('ALT')
    core.resize(10, 6, 8, 16)
    expect(core.snapshot()).toMatchObject({ cols: 10, rows: 6 })
    core.write('\x1b[?1049l')
    expect(core.isAlternateScreen()).toBe(false)
    expect(rowText(core.snapshot(), 0)).toBe('primary')
  })

  it('keeps prior snapshots stable while scrolling and later output changes the screen', () => {
    const core = terminal()
    core.write('one\r\ntwo\r\nthree\r\nfour\r\nfive')
    const bottom = core.snapshot()
    expect(rowText(bottom, 0)).toBe('two')
    core.scroll(-1)
    expect(rowText(core.snapshot(), 0)).toBe('one')
    core.scrollToBottom()
    core.write('\r\nsix')
    expect(rowText(core.snapshot(), 0)).toBe('three')
    expect(rowText(bottom, 0)).toBe('two')
  })

  it('does not repopulate history when macOS clear erases scrollback before the display', () => {
    const core = terminal()
    core.write('old\r\n\x1b]133;A\x07$ \x1b]133;B\x07clear\r\n\x1b]133;C\x07')
    core.write('\x1b[3J\x1b[H\x1b[2J')
    core.write('\x1b]133;D;0\x07\x1b]133;A\x07$ ')
    core.scroll(-100)
    expect(core.snapshot().rowData.map((row) => row.text)).toEqual(['$', '', '', ''])
  })

  it('reports focus only while the application requests DEC mode 1004', () => {
    const core = terminal()
    expect(core.encodeFocus(true)).toBe('')
    core.write('\x1b[?1004h')
    expect(core.snapshot().focusReporting).toBe(true)
    expect(core.encodeFocus(false)).toBe('\x1b[O')
    expect(core.encodeFocus(true)).toBe('\x1b[I')
    core.write('\x1b[?1004l')
    expect(core.snapshot().focusReporting).toBe(false)
    expect(core.encodeFocus(false)).toBe('')
  })

  it('preserves explicit RGB and indexed underline colors', () => {
    const core = terminal()
    core.write('\x1b[4;58;2;12;34;56mA\x1b[58;5;196mB\x1b[59mC')
    const { rowData, styles } = encodeTerminalRows(core.snapshot().rowData)
    const [a, b, c] = decodeTerminalRows(rowData, styles)[0].cells
    expect(a.underlineColor).toEqual({ r: 12, g: 34, b: 56 })
    expect(b.underlineColor).toEqual({ r: 255, g: 0, b: 0 })
    expect(c.underlineColor).toBeUndefined()
  })

  it('extracts selection text from the authoritative grid', () => {
    const core = terminal()
    core.write('hello world')
    core.setSelection({ x: 0, y: 0 }, { x: 4, y: 0 })
    expect(core.selectionText()).toBe('hello')
    core.clearSelection()
    expect(core.selectionText()).toBe('')
  })

  it('reports the applied geometry independently for sibling terminals', () => {
    const first: string[] = []
    const second: string[] = []
    const core = terminal((data) => first.push(data))
    const sibling = terminal((data) => second.push(data))
    const query = '\x1b[14t\x1b[16t\x1b[18t'
    core.write(query)
    core.resize(128, 24, 9, 18)
    core.write(query)
    core.dispose()
    sibling.write(query)
    const initial = '\x1b[4;64;160t\x1b[6;16;8t\x1b[8;4;20t'
    expect(first.join('')).toBe(initial + '\x1b[4;432;1152t\x1b[6;18;9t\x1b[8;24;128t')
    expect(second.join('')).toBe(initial)
  })

  it('preserves legacy mouse bytes and suppresses redundant cell motion only outside pixel mode', () => {
    const core = terminal()
    const input = {
      action: 'press' as const,
      button: 1,
      mods: 0,
      x: 8,
      y: 16,
      screenWidth: 160,
      screenHeight: 64,
      cellWidth: 8,
      cellHeight: 16,
      paddingLeft: 0,
      paddingRight: 0,
      paddingTop: 0,
      paddingBottom: 0,
      anyButtonPressed: false
    }
    core.resize(128, 24, 8, 16)
    core.write('\x1b[?1000h')
    const reports = [95, 96, 97].map((column) =>
      core.encodeMouse({ ...input, screenWidth: 1024, x: (column - 1) * 8 + 1 })
    )
    expect(reports.map((report) => report.toString('hex'))).toEqual(['1b5b4d207f22', '1b5b4d208022', '1b5b4d208122'])
    core.write('\x1b[?1000l')
    expect(core.encodeMouse(input).toString()).toBe('')
    core.write('\x1b[?1000h\x1b[?1006h')
    expect(core.encodeMouse(input).toString()).toBe('\x1b[<0;2;2M')
    core.resize(100, 4, 8.4, 16.4)
    const fractional = { ...input, x: 8.4 * 78 + 1, y: 16.4 + 1, cellWidth: 8.4, cellHeight: 16.4, screenWidth: 840 }
    expect(core.encodeMouse(fractional).toString()).toBe('\x1b[<0;79;2M')
    core.write('\x1b[?1016h')
    expect(core.encodeMouse(fractional).toString()).toBe(
      `\x1b[<0;${Math.floor(fractional.x)};${Math.floor(fractional.y)}M`
    )
    core.write('\x1b[?1016l\x1b[?1003h\x1b[?1006h')
    const move = (x: number) => core.encodeMouse({ ...input, action: 'motion', x, anyButtonPressed: true }).toString()
    expect([move(24), move(25), move(32)]).toEqual(['\x1b[<32;4;2M', '', '\x1b[<32;5;2M'])
    core.write('\x1b[?1016h')
    expect(move(33)).not.toBe('')
    expect(move(34)).not.toBe('')
  })

  it('refreshes WASM views after memory growth', () => {
    const core = terminal()
    core.write('before')
    core.snapshot()
    runtime.memory.grow(1)
    core.write('\rafter!')
    expect(rowText(core.snapshot(), 0)).toBe('after!')
  })

  it('isolates separate owner runtimes and terminal modes', async () => {
    const otherRuntime = await GhosttyRuntime.create(assets)
    const first = terminal()
    const second = terminal(() => {}, otherRuntime)
    first.write('private\x1b[?1h')
    second.write('other')
    expect(otherRuntime.memory).not.toBe(runtime.memory)
    expect(rowText(second.snapshot(), 0)).toBe('other')
    expect(second.encodeKey(arrowUp)).toBe('\x1b[A')
    expect(first.encodeKey(arrowUp)).toBe('\x1bOA')
  })

  it('observes synchronized-output ends opened and reopened within a single write', () => {
    const core = terminal()
    const frames: Array<{ text: string; synchronized: boolean }> = []
    const recordFrame = () => {
      frames.push({
        text: rowText(core.snapshot(), 0),
        synchronized: core.isSynchronizedOutput()
      })
    }

    core.write('\x1b[?2026hframe1\x1b[?2026l\x1b[?2026h\rframe2', recordFrame)
    expect(frames).toEqual([{ text: 'frame1', synchronized: false }])
    expect(core.isSynchronizedOutput()).toBe(true)
    expect(rowText(core.snapshot(), 0)).toBe('frame2')

    core.write('\x1b[?2026l\x1b[?2026h\rframe3\x1b[?2026l\x1b[?2026h\rframe4', recordFrame)
    expect(frames).toEqual([
      { text: 'frame1', synchronized: false },
      { text: 'frame2', synchronized: false },
      { text: 'frame3', synchronized: false }
    ])
    expect(core.isSynchronizedOutput()).toBe(true)
    expect(rowText(core.snapshot(), 0)).toBe('frame4')

    core.write('\x1b[?2026l', recordFrame)
    expect(frames).toEqual([
      { text: 'frame1', synchronized: false },
      { text: 'frame2', synchronized: false },
      { text: 'frame3', synchronized: false },
      { text: 'frame4', synchronized: false }
    ])
    expect(core.isSynchronizedOutput()).toBe(false)
  })

  it('observes synchronized-output ends after a split enable sequence and guards disposal in callback', () => {
    const core = terminal()
    const frames: string[] = []

    core.write('\x1b[?2026', () => frames.push(rowText(core.snapshot(), 0)))
    expect(frames).toEqual([])
    expect(core.isSynchronizedOutput()).toBe(false)

    core.write('hsplit1\x1b[?2026l\x1b[?2026h\rsplit2', () => frames.push(rowText(core.snapshot(), 0)))
    expect(frames).toEqual(['split1'])
    expect(core.isSynchronizedOutput()).toBe(true)

    const disposing = terminal()
    disposing.write('\x1b[?2026hdone\x1b[?2026l', () => disposing.dispose())

    const disposingMidChunk = terminal()
    expect(() =>
      disposingMidChunk.write('\x1b[?2026hfirst\x1b[?2026l\x1b[?2026hsecond', () => disposingMidChunk.dispose())
    ).toThrow('disposed')
  })
})
