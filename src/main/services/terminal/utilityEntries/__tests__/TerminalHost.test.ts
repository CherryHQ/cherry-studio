import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import type {
  GhosttyRow,
  GhosttyTheme,
  TerminalBlockSummary,
  TerminalViewFrame,
  TerminalViewLayout
} from '@shared/types/terminal'
import { projectTerminalView, terminalVisibleSpans } from '@shared/utils/terminalBlockLayout'
import { decodeTerminalRows } from '@shared/utils/terminalFrame'

import {
  terminalConversationId,
  terminalGeneration,
  terminalOperationId,
  terminalResourceId,
  type TerminalCleanup,
  type TerminalCommand,
  type TerminalContext,
  type TerminalLaunch,
  type TerminalMutation
} from '../../contracts'
import type { ManagedProcessOptions } from '../ManagedProcess'

const { processes, FakeManagedProcess } = vi.hoisted(() => {
  const processes = new Map<string, FakeManagedProcess>()
  class FakeManagedProcess {
    constructor(readonly options: ManagedProcessOptions) {
      processes.set(options.id, this)
    }

    start = vi.fn(async () => {})
    write = vi.fn<(data: string | Buffer) => Promise<void>>(async () => {})
    resize = vi.fn()
    close = vi.fn(async (): Promise<TerminalCleanup> => {
      this.options.onClosed('confirmed')
      return 'confirmed'
    })

    emitOutput(data: Uint8Array, source: 'stdout' | 'stderr' | 'terminal') {
      this.options.onOutput(data, source)
    }
  }
  return { processes, FakeManagedProcess }
})

vi.mock('../ManagedProcess', () => ({ ManagedProcess: FakeManagedProcess }))

import { ShellOutput } from '../../../../ai/runtime/terminal/ShellOutput'
import { TerminalHost } from '../TerminalHost'

type OutputFrame = {
  start: number
  next: number
  end: number
  truncated: boolean
  source: 'stdout' | 'stderr' | 'terminal'
  data: Buffer
}

const context: TerminalContext = { contextId: 'runtime', bindingId: 'connection', revision: 0 }
const root = process.cwd()
const pipeLaunch: Extract<TerminalLaunch, { kind: 'pipe' }> = {
  kind: 'pipe',
  shell: 'bash',
  file: '/bin/bash',
  args: ['--noprofile', '--norc', '-c', 'true'],
  cwd: root,
  env: { PATH: '/usr/bin:/bin' },
  stdin: ''
}
const logger = { debug() {}, info() {}, warn() {}, error() {} }

async function createHarness(launch: TerminalLaunch = pipeLaunch) {
  const host = new TerminalHost(
    {
      host: {
        conversationId: terminalConversationId.parse(randomUUID()),
        generation: terminalGeneration.parse(randomUUID())
      },
      helperFile: path.join(root, 'resources/binaries', `${process.platform}-${process.arch}`, 'terminal-scope'),
      ghosttyDirectory: path.join(root, 'resources/terminal/ghostty'),
      integrationDirectory: path.join(root, 'resources/terminal/shellIntegration')
    },
    logger
  )
  let sequence = 0
  const run = (command: TerminalCommand) => {
    sequence++
    const mutation: TerminalMutation = {
      host: host.init.host,
      admissionRevision: 0,
      operation: { id: terminalOperationId.parse(`${host.init.host.generation}:${sequence}`), sequence },
      command
    }
    return host.mutate(mutation)
  }

  await run({ kind: 'bind', context })
  const id = terminalResourceId.parse(randomUUID())
  const receipt = await run({
    kind: 'start',
    id,
    context,
    retention: launch.kind === 'pty' ? { kind: 'session' } : { kind: 'turn', turnId: 'turn-1' },
    launch
  })
  expect(receipt.kind).toBe('resource')

  const proc = processes.get(id)
  if (!proc) throw new Error(`Missing FakeManagedProcess for ${id}`)

  const observeUntil = async (expectedEnd: number): Promise<OutputFrame[]> => {
    const frames: OutputFrame[] = []
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      await host.observe(host.init.host, {
        signal: controller.signal,
        input: (async function* () {})(),
        logger,
        write: async (frame) => {
          if (frame.metadata.kind !== 'output') return
          frames.push({
            start: Number(frame.metadata.start),
            next: Number(frame.metadata.next),
            end: Number(frame.metadata.end),
            truncated: Boolean(frame.metadata.truncated),
            source: frame.metadata.source as 'stdout' | 'stderr' | 'terminal',
            data: frame.payload ? Buffer.from(frame.payload) : Buffer.alloc(0)
          })
          if (Number(frame.metadata.next) >= expectedEnd) controller.abort()
        }
      })
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
    expect(frames.at(-1)?.next ?? 0).toBe(expectedEnd)
    return frames
  }

  const dispose = async () => {
    processes.delete(id)
    await host.seal(host.init.host, 1)
  }

  return { host, proc, observeUntil, dispose, run, id }
}

async function readyShell(shell: 'bash' | 'zsh' | 'powershell') {
  const { proc, run, id, dispose } = await createHarness({
    kind: 'pty',
    shell,
    file: `/bin/${shell}`,
    args: [],
    cwd: root,
    env: {},
    cols: 80,
    rows: 24
  })
  onTestFinished(dispose)
  const prefix = `\x1b]633;Cherry;${proc.options.launch.env.CHERRY_TERMINAL_TOKEN};`
  const prompt = `${prefix}1;P;0;${Buffer.from(root).toString('base64')}`
  proc.emitOutput(Buffer.from(prompt + (shell === 'bash' ? ';accept-line\x07' : `\x07${prefix}2;R;1\x07`)), 'terminal')
  const submit = (data: string) =>
    run({
      kind: 'shell-command',
      id,
      actor: { kind: 'agent', context },
      controlRevision: 0,
      promptRevision: 1,
      draftRevision: shell === 'bash' ? 1 : 2,
      commandId: 'probe',
      data
    })
  return { submit, run, id, write: proc.write }
}

describe('TerminalHost shell-command', () => {
  it('writes one printable Zsh line that decodes to the exact submitted bytes', async () => {
    const { submit, write } = await readyShell('zsh')
    const controls = Array.from({ length: 31 }, (_, index) => String.fromCharCode(index + 1)).join('')
    const data = `printf '%s' "A\tB\t0\ta\tF${controls}\x7f中文🙂''\\'; echo INJECTED; '"`
    expect(await submit(data)).toMatchObject({ kind: 'resource' })
    expect(write).toHaveBeenCalledTimes(1)
    const line = String(write.mock.calls[0][0])
    expect(line).toMatch(/^__cherry_pending=1; builtin eval -- \$'[\x20-\x7e]+'\r$/)
    if (process.platform !== 'win32' && existsSync('/bin/zsh')) {
      const quoted = line.slice('__cherry_pending=1; builtin eval -- '.length, -1)
      expect(execFileSync('/bin/zsh', ['-f', '-c', `builtin printf '%s' ${quoted}`])).toEqual(Buffer.from(data))
    }
  })

  it('rejects invalid input and oversized encoded Zsh lines before writing', async () => {
    const { submit, write } = await readyShell('zsh')
    for (const data of ['', 'a\0b', 'a'.repeat(32 * 1024 + 1)]) {
      expect(await submit(data)).toEqual({ kind: 'rejected', reason: 'unsupported' })
    }
    expect(await submit('\t'.repeat(16 * 1024))).toEqual({ kind: 'rejected', reason: 'capacity_exceeded' })
    expect(write).not.toHaveBeenCalled()
    expect(await submit('a'.repeat(32 * 1024))).toMatchObject({ kind: 'resource' })
  })

  it('keeps Bash ANSI-C quoting and the agent drain guard', async () => {
    const { submit, write } = await readyShell('bash')
    await submit("echo 'A\tB\\C'\n")
    expect(write).toHaveBeenCalledWith(String.raw`__cherry_pending=1; builtin eval -- $'echo \'A\x09B\\C\'\x0a'` + '\r')
  })

  it('passes the UTF-8 PowerShell script through Base64 with the drain guard', async () => {
    const { submit, write } = await readyShell('powershell')
    const data = "echo '中\tB\\C'"
    await submit(data)
    const line = String(write.mock.calls[0][0])
    expect(line).toMatch(/^\$global:__CherryDrain = \$true; Invoke-Expression /)
    const encoded = line.match(/FromBase64String\('([^']+)'\)/)![1]
    expect(Buffer.from(encoded, 'base64').toString()).toMatch(`${data}\n; $global:__CherryCommandResult = `)
  })

  it('rejects user shell-command on an agent-controlled terminal and omits the drain guard once user holds control', async () => {
    const { run, id, write } = await readyShell('zsh')
    expect(
      await run({
        kind: 'shell-command',
        id,
        actor: { kind: 'user' },
        controlRevision: 0,
        promptRevision: 1,
        draftRevision: 2,
        commandId: 'user:1',
        data: 'echo denied'
      })
    ).toEqual({ kind: 'rejected', reason: 'stale_control' })
    expect(write).not.toHaveBeenCalled()

    const taken = await run({
      kind: 'control',
      id,
      actor: { kind: 'user' },
      controlRevision: 0,
      target: { kind: 'user' }
    })
    expect(taken).toMatchObject({ kind: 'resource', resource: { control: { kind: 'user' }, controlRevision: 1 } })

    expect(
      await run({
        kind: 'shell-command',
        id,
        actor: { kind: 'user' },
        controlRevision: 1,
        promptRevision: 1,
        draftRevision: 2,
        commandId: 'user:2',
        data: 'echo hello\nworld'
      })
    ).toMatchObject({ kind: 'resource' })
    expect(write).toHaveBeenCalledWith(String.raw`builtin eval -- $'echo hello\x0aworld'` + '\r')
  })
})

describe('TerminalHost view projection', () => {
  const encode = (value: string) => Buffer.from(value).toString('base64')

  async function openTerminal(size = { cols: 40, rows: 12 }) {
    const { host, proc, id, dispose } = await createHarness({
      kind: 'pty',
      shell: 'bash',
      file: '/bin/bash',
      args: [],
      cwd: root,
      env: {},
      ...size
    })
    onTestFinished(dispose)
    const ref = { host: host.init.host, id, viewId: 'view' }
    let boundary = 0
    const event = (fields: string) =>
      `\x1b]633;Cherry;${proc.options.launch.env.CHERRY_TERMINAL_TOKEN};${++boundary};${fields}\x07`
    const emit = (text: string) => proc.emitOutput(Buffer.from(text), 'terminal')
    const start = (command: string, cwd = root) =>
      emit(`${event(`P;0;${encode(cwd)}`)}$ ${command}\r\n${event(`B;${encode(command)}`)}`)
    const view = (intent: Partial<TerminalViewLayout> = {}) => {
      const layout = {
        revision: 1,
        geometryEpoch: 0,
        rows: 12,
        offset: 0,
        anchor: null,
        leadingRows: 0,
        hiddenHeader: null,
        expandedBlocks: [],
        ...intent
      }
      const frame = host.view({ ...ref, rowStart: 0, offset: 0, revision: null, layout })
      expect(frame).toMatchObject({ complete: true, layoutRevision: 1 })
      const lines = frame.snapshot.rowData.map((row) => row.text.trimEnd())
      return { frame, lines, project: (blocks: TerminalBlockSummary[]) => project(layout, frame, blocks) }
    }
    const project = (layout: TerminalViewLayout, frame: ReturnType<typeof host.view>, blocks: TerminalBlockSummary[]) =>
      projectTerminalView(layout, {
        blocks,
        total: frame.sourceTotal!,
        contentEnd: frame.sourceContentEnd,
        rows: frame.snapshot.rows
      })
    const list = (indexRevision: number) => {
      const blocks: TerminalBlockSummary[] = []
      let cursor: string | null = null
      do {
        const page = host.listBlocks({ ...ref, cursor, expectedIndexRevision: indexRevision, limit: 32 })
        if (page.kind !== 'blocks') throw new Error('Stale block list')
        blocks.push(...page.blocks)
        cursor = page.cursor
      } while (cursor)
      return blocks
    }
    /** Each visible header must sit directly above the command row that the same frame returned. */
    const headedCommands = ({ frame, lines, project }: ReturnType<typeof view>) => {
      const { runs, top, rows } = project(list(frame.blockIndexRevision!))
      return runs.flatMap((run) => {
        const command = run.start + run.count - top
        if (run.kind !== 'controls' || run.start < top || command >= rows) return []
        expect(lines[command]).toBe(`$ ${run.block.command}`)
        return [run.block.command]
      })
    }
    return { host, ref, emit, start, view, list, headedCommands }
  }

  it('projects the newest rows for every request without relisting blocks while output keeps arriving', async () => {
    const { emit, start, view } = await openTerminal()
    start('build')
    const listed = view().frame.blockIndexRevision
    for (let line = 1; line <= 60; line++) {
      emit(`line ${line}\r\n`)
      const { frame, lines } = view()
      expect(lines.filter(Boolean).at(-1)).toBe(`line ${line}`)
      expect(frame.snapshot.cursorVisible).toBe(true)
      expect(frame.blockIndexRevision).toBe(listed)
    }
  })

  it.each([
    ['command', 'x'.repeat(7950), root],
    ['directory', 'build', `/${'d'.repeat(7950)}`]
  ])('reports where running output ends when a long %s exceeds the frame budget', async (_, command, cwd) => {
    const { emit, start, view, list } = await openTerminal()
    start('earlier')
    start(command, cwd)
    const listed = view().frame
    const [running] = list(listed.blockIndexRevision!).slice(-1)
    expect(running).toMatchObject({ command, cwd, status: 'running' })
    emit('output\r\n'.repeat(40))
    const { frame } = view()
    expect(frame.blockIndexRevision).toBe(listed.blockIndexRevision)
    expect(frame.blocks).toEqual([
      {
        ...running,
        command: null,
        cwd: null,
        contentRevision: expect.any(Number),
        end: { x: 0, y: running.end!.y + 40 }
      }
    ])
    expect(frame.blocks![0].contentRevision).toBeGreaterThan(running.contentRevision)
  })

  it('keeps headers on their commands when a finished command, a clear or more output lands before the list', async () => {
    const { emit, start, view, headedCommands } = await openTerminal()
    for (let index = 1; index <= 60; index++) {
      start(`command ${index}`)
      emit(`output ${index}\r\n`)
      const shown = view()
      start(`late ${index}`)
      expect(headedCommands(shown)).toContain(`command ${index}`)
    }
    start('clear')
    emit('\x1b[H\x1b[2J\x1b[3J')
    start('after')
    const cleared = view()
    emit('more\r\n'.repeat(30))
    expect(headedCommands(cleared)).toEqual(['after'])
    expect(view().lines.filter(Boolean)).toEqual(Array(11).fill('more'))
  })

  it('keeps the row being read in place while output arrives below it', async () => {
    const { emit, start, view } = await openTerminal()
    start('build')
    for (let line = 1; line <= 40; line++) emit(`line ${line}\r\n`)
    const { frame, lines, project } = view({ offset: 10 })
    const [first] = terminalVisibleSpans(project(frame.blocks!))
    for (let line = 41; line <= 80; line++) {
      emit(`line ${line}\r\n`)
      expect(view({ offset: 10, anchor: { source: first.sourceStart, target: first.targetStart } }).lines).toEqual(
        lines
      )
    }
  })

  it('reports a non-zero scrollOffset for projected scrolled-up views while keeping incremental baselines', async () => {
    const { host, ref, emit, start, view } = await openTerminal()
    start('build')
    for (let line = 1; line <= 40; line++) emit(`line ${line}\r\n`)
    const initial = view({ offset: 10 })
    expect(initial.frame.scrollOffset).toBe(10)
    const [first] = terminalVisibleSpans(initial.project(initial.frame.blocks!))
    const anchoredLayout: TerminalViewLayout = {
      revision: 2,
      geometryEpoch: 0,
      rows: 12,
      offset: 10,
      anchor: { source: first.sourceStart, target: first.targetStart },
      leadingRows: 0,
      hiddenHeader: null,
      expandedBlocks: []
    }
    const unchanged = host.view({
      ...ref,
      rowStart: 0,
      offset: 0,
      revision: initial.frame.revision,
      layout: anchoredLayout
    })
    expect(unchanged.baseRevision).toBe(initial.frame.revision)
    expect(unchanged.scrollOffset).toBe(10)
    for (let line = 41; line <= 45; line++) emit(`line ${line}\r\n`)
    const grown = host.view({
      ...ref,
      rowStart: 0,
      offset: 0,
      revision: unchanged.revision,
      layout: { ...anchoredLayout, revision: 3 }
    })
    expect(grown.baseRevision).toBe(unchanged.revision)
    expect(grown.scrollOffset).toBe(15)
  })

  it('sends a colorful screen in several chunks without losing a row', async () => {
    const { host, ref, emit } = await openTerminal({ cols: 160, rows: 12 })
    const lines = Array.from({ length: 12 }, (_, line) => `row ${line} `.padEnd(160, 'x'))
    emit(
      lines
        .map((text, line) => Array.from(text, (value, x) => `\x1b[38;2;${line};${x};0m${value}`).join(''))
        .join('\r\n')
    )
    const rows: GhosttyRow[] = []
    const chunks: TerminalViewFrame[] = []
    do {
      const revision = chunks[0]?.revision ?? null
      const chunk = host.view({ ...ref, rowStart: rows.length, offset: 0, revision })
      const { styles, snapshot } = chunk
      expect(chunk.rowIndices.length).toBeGreaterThan(0)
      expect(Buffer.byteLength(JSON.stringify({ styles, rowData: snapshot.rowData }))).toBeLessThanOrEqual(24 * 1024)
      expect(chunk.rowIndices).toEqual(snapshot.rowData.map((_, index) => rows.length + index))
      rows.push(...decodeTerminalRows(snapshot.rowData, styles))
      chunks.push(chunk)
    } while (!chunks.at(-1)!.complete)
    expect(chunks.length).toBeGreaterThan(2)
    expect(rows.map((row) => row.text)).toEqual(lines)
    expect(rows.map((row) => row.cells.map((cell) => cell.foreground))).toEqual(
      lines.map((text, line) => Array.from(text, (_, x) => ({ r: line, g: x, b: 0 })))
    )
  })

  it('does not report changes when two windows draw one idle terminal in different themes', async () => {
    const { host, ref, start } = await openTerminal()
    start('build')
    const theme = (level: number): GhosttyTheme => {
      const color = { r: level, g: level, b: level }
      return { foreground: color, background: color, cursor: color }
    }
    const pull = (viewId: string, level: number, revision: number | null) =>
      host.view({ ...ref, viewId, rowStart: 0, offset: 0, revision, theme: theme(level) })
    let light = pull('light', 250, null)
    let dark = pull('dark', 5, null)
    const settled = { light: light.revision, dark: dark.revision, resource: dark.resource.revision }
    for (let round = 0; round < 3; round++) {
      light = pull('light', 250, light.revision)
      dark = pull('dark', 5, dark.revision)
      expect([light.snapshot.background.r, dark.snapshot.background.r]).toEqual([250, 5])
    }
    expect({ light: light.revision, dark: dark.revision, resource: dark.resource.revision }).toEqual(settled)
  })
})

function assertContiguousBytes(
  frames: OutputFrame[],
  expectedStart: number,
  expectedData: Buffer,
  firstTruncated: boolean
) {
  expect(frames[0]?.start).toBe(expectedStart)
  expect(frames[0]?.truncated).toBe(firstTruncated)
  let cursor = expectedStart
  for (const [index, frame] of frames.entries()) {
    expect(frame.start).toBe(cursor)
    expect(frame.next).toBe(frame.start + frame.data.length)
    expect(frame.data.length).toBeGreaterThan(0)
    expect(frame.data.length).toBeLessThanOrEqual(60 * 1024)
    if (index > 0) expect(frame.truncated).toBe(false)
    cursor = frame.next
  }
  expect(Buffer.concat(frames.map((frame) => frame.data))).toEqual(expectedData)
}

describe('TerminalHost.observe source metadata handling', () => {
  it('preserves retained capture bytes and exact stdout/stderr tags when >4,096 source runs occur', async () => {
    const harness = await createHarness()
    try {
      const totalRuns = 4200
      const chunkBytes = 4
      const chunks: Buffer[] = []
      for (let i = 0; i < totalRuns; i++) {
        const buf = Buffer.from(String(i).padStart(chunkBytes, '0'))
        chunks.push(buf)
        harness.proc.emitOutput(buf, i % 2 === 0 ? 'stdout' : 'stderr')
      }
      const expected = Buffer.concat(chunks)
      const frames = await harness.observeUntil(expected.length)

      assertContiguousBytes(frames, 0, expected, false)

      expect(frames).toHaveLength(totalRuns)
      for (let i = 0; i < totalRuns; i++) {
        expect(frames[i]).toMatchObject({
          start: i * chunkBytes,
          next: (i + 1) * chunkBytes,
          source: i % 2 === 0 ? 'stdout' : 'stderr',
          truncated: false
        })
      }
    } finally {
      await harness.dispose()
    }
  })

  it('decodes split UTF-8 characters across >4,096 alternating pipe runs through ShellOutput without stream corruption', async () => {
    const harness = await createHarness()
    try {
      const zhong = Buffer.from('中', 'utf8')
      const stdoutChunks: Buffer[] = []

      // Run 0: stderr byte 0 of '中'; Run 1: stdout; Run 2: stderr bytes 1..2 of '中';
      // followed by 4,098 alternating stdout/stderr runs before observe() starts.
      harness.proc.emitOutput(zhong.subarray(0, 1), 'stderr')
      const firstStdout = Buffer.from('first-out')
      stdoutChunks.push(firstStdout)
      harness.proc.emitOutput(firstStdout, 'stdout')
      harness.proc.emitOutput(zhong.subarray(1), 'stderr')

      let expectedTotal = zhong.length + firstStdout.length
      let stderrTailCount = 0
      for (let i = 0; i < 4098; i++) {
        if (i % 2 === 0) {
          const buf = Buffer.from(`o${i % 10}`)
          stdoutChunks.push(buf)
          expectedTotal += buf.length
          harness.proc.emitOutput(buf, 'stdout')
        } else {
          stderrTailCount++
          expectedTotal += 1
          harness.proc.emitOutput(Buffer.from('e'), 'stderr')
        }
      }

      const frames = await harness.observeUntil(expectedTotal)

      let decodedStdout = ''
      let decodedStderr = ''
      const shellOutput = new ShellOutput(undefined, (text, source) => {
        if (source === 'stdout') decodedStdout += text
        else decodedStderr += text
      })
      for (const frame of frames) {
        if (frame.truncated) throw new Error('Shell output observation was truncated')
        shellOutput.push(frame.data, frame.source === 'stderr' ? 'stderr' : 'stdout')
      }
      shellOutput.close()

      expect(decodedStdout).toBe(Buffer.concat(stdoutChunks).toString('utf8'))
      expect(decodedStderr).toBe(`中${'e'.repeat(stderrTailCount)}`)
      expect(decodedStdout).not.toContain('\uFFFD')
      expect(decodedStderr).not.toContain('\uFFFD')
    } finally {
      await harness.dispose()
    }
  })

  it('bounds large single-source runs to 60 KiB frames without dropping bytes across >4,096 runs', async () => {
    const harness = await createHarness()
    try {
      const chunks: Buffer[] = []
      const prefixChunk = 20 * 1024
      for (let i = 0; i < 4; i++) {
        const buf = Buffer.alloc(prefixChunk, 65 + i)
        chunks.push(buf)
        harness.proc.emitOutput(buf, i % 2 === 0 ? 'stdout' : 'stderr')
      }
      for (let i = 0; i < 4096; i++) {
        const buf = Buffer.from([97 + (i % 26)])
        chunks.push(buf)
        harness.proc.emitOutput(buf, i % 2 === 0 ? 'stdout' : 'stderr')
      }
      const expected = Buffer.concat(chunks)
      const frames = await harness.observeUntil(expected.length)

      assertContiguousBytes(frames, 0, expected, false)
      expect(frames[0]).toMatchObject({ start: 0, next: 20 * 1024, source: 'stdout', truncated: false })
      expect(frames[1]).toMatchObject({ start: 20 * 1024, next: 40 * 1024, source: 'stderr', truncated: false })
      expect(frames[2]).toMatchObject({ start: 40 * 1024, next: 60 * 1024, source: 'stdout', truncated: false })
      expect(frames[3]).toMatchObject({ start: 60 * 1024, next: 80 * 1024, source: 'stderr', truncated: false })
      expect(frames[4]).toMatchObject({ start: 80 * 1024, next: 80 * 1024 + 1, source: 'stdout', truncated: false })
    } finally {
      await harness.dispose()
    }
  })

  it('reports genuine 2 MiB capture overflow truncation for both single-source and rolled-source tails', async () => {
    const cap = 2 * 1024 * 1024

    // Positive control: single-source overflow where source metadata still covers the retained start.
    const singleHarness = await createHarness()
    try {
      const overflowChunk = Buffer.alloc(cap + 100 * 1024, 87)
      singleHarness.proc.emitOutput(overflowChunk, 'stdout')
      const frames = await singleHarness.observeUntil(overflowChunk.length)
      assertContiguousBytes(frames, 100 * 1024, overflowChunk.subarray(100 * 1024), true)
      expect(frames.every((frame) => frame.source === 'stdout')).toBe(true)
    } finally {
      await singleHarness.dispose()
    }

    // Overflow followed by >4,096 alternating chunks so sources[0].start exceeds capture's retained start.
    const rolledHarness = await createHarness()
    try {
      const overflowChunk = Buffer.alloc(cap + 100 * 1024, 88)
      rolledHarness.proc.emitOutput(overflowChunk, 'stdout')

      const tailChunks: Buffer[] = []
      for (let i = 0; i < 4100; i++) {
        const buf = Buffer.from(String(i).padStart(4, '0'))
        tailChunks.push(buf)
        rolledHarness.proc.emitOutput(buf, i % 2 === 0 ? 'stdout' : 'stderr')
      }
      const all = Buffer.concat([overflowChunk, ...tailChunks])
      const expectedStart = all.length - cap
      const expectedRetained = all.subarray(expectedStart)

      const frames = await rolledHarness.observeUntil(all.length)
      assertContiguousBytes(frames, expectedStart, expectedRetained, true)
    } finally {
      await rolledHarness.dispose()
    }
  })

  it('ignores empty chunks so zero-length source spans do not crash observe()', async () => {
    const harness = await createHarness()
    try {
      const first = Buffer.from('0000')
      harness.proc.emitOutput(first, 'stdout')
      harness.proc.emitOutput(new Uint8Array(0), 'stderr')

      const tail: Buffer[] = [first]
      for (let i = 1; i <= 4095; i++) {
        const buf = Buffer.from(String(i).padStart(4, '0'))
        tail.push(buf)
        harness.proc.emitOutput(buf, i % 2 === 1 ? 'stdout' : 'stderr')
      }
      const expected = Buffer.concat(tail)
      const frames = await harness.observeUntil(expected.length)

      assertContiguousBytes(frames, 0, expected, false)
      // Ignoring the empty stderr chunk lets the first stdout run coalesce with run 1, keeping all 4,096 runs tagged.
      expect(frames[0]).toMatchObject({ start: 0, next: 8, source: 'stdout', truncated: false })
    } finally {
      await harness.dispose()
    }
  })
})
