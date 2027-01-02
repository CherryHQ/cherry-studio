import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'path'

import { afterEach, describe, expect, it, vi } from 'vitest'

const { binaryPath } = vi.hoisted(() => ({ binaryPath: { current: process.execPath } }))

vi.mock('@main/utils/binaryResolver', () => ({ getBinaryPath: async () => binaryPath.current }))
vi.mock('@main/utils/binaryEnv', () => ({ getBinaryExecutionEnv: () => ({}) }))

import { streamRipgrep } from '../types'

// The real ripgrep is replaced by `node -e <script>` so each test controls the child's output and lifetime.
const ENDLESS_STDOUT = `let i = 0; const w = () => { while (process.stdout.write('line ' + i++ + '\\n')) {} process.stdout.once('drain', w) }; w()`

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
  const collected: string[] = []
  for await (const line of lines) collected.push(line)
  return collected
}

describe('streamRipgrep', () => {
  afterEach(() => {
    binaryPath.current = process.execPath
  })

  it('kills the process when the consumer stops reading early', async () => {
    const rg = await streamRipgrep(['-e', ENDLESS_STDOUT], { timeoutMs: 10_000 })
    const lines: string[] = []
    for await (const line of rg.lines) {
      lines.push(line)
      if (lines.length === 5) break
    }

    const result = await rg.result
    expect(lines).toEqual(['line 0', 'line 1', 'line 2', 'line 3', 'line 4'])
    expect(result).toMatchObject({ started: true, exitCode: null, timedOut: false })
  })

  it('kills the process and reports the timeout when it runs too long', async () => {
    const rg = await streamRipgrep(['-e', 'setTimeout(() => {}, 60_000)'], { timeoutMs: 200 })
    await collect(rg.lines)

    expect(await rg.result).toMatchObject({ started: true, exitCode: null, timedOut: true })
  })

  it.each(['before the start', 'while it runs'])('kills the process when the signal aborts %s', async (when) => {
    const controller = new AbortController()
    if (when === 'before the start') controller.abort()
    const rg = await streamRipgrep(['-e', `process.stdout.write('done\\npart'); setTimeout(() => {}, 60_000)`], {
      timeoutMs: 10_000,
      signal: controller.signal
    })
    const lines: string[] = []
    for await (const line of rg.lines) {
      lines.push(line)
      controller.abort()
    }

    // The half-written `part` must not surface as a result line.
    expect(lines).toEqual(when === 'before the start' ? [] : ['done'])
    expect(await rg.result).toMatchObject({ started: true, exitCode: null, timedOut: false })
  })

  it('drops the unterminated last line when the timeout kills the process mid-write', async () => {
    const rg = await streamRipgrep(
      ['-e', `process.stdout.write('{"a":1}\\n{"b":2}\\n{"type":"ma'); setTimeout(() => {}, 60_000)`],
      { timeoutMs: 500 }
    )

    expect(await collect(rg.lines)).toEqual(['{"a":1}', '{"b":2}'])
    expect(await rg.result).toMatchObject({ timedOut: true })
  })

  it('keeps only the head of stderr and passes the exit code through', async () => {
    const rg = await streamRipgrep(['-e', `process.stderr.write('e'.repeat(100_000)); process.exitCode = 2`], {
      timeoutMs: 10_000
    })
    await collect(rg.lines)

    const result = await rg.result
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toBe('e'.repeat(8 * 1024))
  })

  it('stops at the last whole character even when later stderr chunks would fit', async () => {
    // A suffix larger than the pipe buffer forces more data after the cut through the emoji.
    const script = `process.stderr.write('a' + '😀'.repeat(5000) + 'Z'.repeat(1024 * 1024)); process.exitCode = 2`
    const rg = await streamRipgrep(['-e', script], { timeoutMs: 10_000 })
    await collect(rg.lines)

    expect(await rg.result).toMatchObject({ exitCode: 2, stderr: 'a' + '😀'.repeat(4095) })
  })

  it('reports a binary that cannot be started', async () => {
    binaryPath.current = path.join(process.cwd(), 'no-such-ripgrep-binary')
    const rg = await streamRipgrep(['--version'], { timeoutMs: 10_000 })
    expect(await collect(rg.lines)).toEqual([])
    expect(await rg.result).toMatchObject({ started: false, exitCode: null })
  })

  it('runs the child process in options.cwd when provided', async () => {
    const tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'stream-ripgrep-cwd-')))
    try {
      const rg = await streamRipgrep(['-e', 'console.log(process.cwd())'], {
        timeoutMs: 10_000,
        cwd: tempDir
      })
      const lines = await collect(rg.lines)
      const result = await rg.result

      expect(result).toMatchObject({ started: true, exitCode: 0 })
      expect(lines).toHaveLength(1)
      expect(await fs.realpath(lines[0])).toBe(tempDir)
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })
})
