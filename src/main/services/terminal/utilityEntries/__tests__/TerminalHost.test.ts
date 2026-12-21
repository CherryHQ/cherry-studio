import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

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

  return { proc, observeUntil, dispose, run, id }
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
  return { submit, write: proc.write }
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
