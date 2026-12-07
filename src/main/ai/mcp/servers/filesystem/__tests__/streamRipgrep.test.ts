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

  it('reports a binary that cannot be started', async () => {
    binaryPath.current = path.join(process.cwd(), 'no-such-ripgrep-binary')
    const rg = await streamRipgrep(['--version'], { timeoutMs: 10_000 })
    expect(await collect(rg.lines)).toEqual([])
    expect(await rg.result).toMatchObject({ started: false, exitCode: null })
  })

  it('observes split CRLF lines and an unterminated final stderr line before the result settles', async () => {
    const onStderrLine = vi.fn()
    const rg = await streamRipgrep(
      ['-e', "process.stderr.write('dé'); setTimeout(() => process.stderr.write('bug\\r\\nerror\\r\\nlast'), 50)"],
      { timeoutMs: 10_000, onStderrLine }
    )
    await collect(rg.lines)

    expect((await rg.result).stderr).toBe('débug\nerror\nlast')
    expect(onStderrLine.mock.calls).toEqual([['débug'], ['error'], ['last']])
  })

  it('filters lines before the diagnostic cap and keeps observing after the cap fills', async () => {
    const onStderrLine = vi.fn((line: string) => line !== 'debug')
    const rg = await streamRipgrep(
      ['-e', "process.stderr.write('debug\\n'.repeat(2000) + 'real error\\n' + 'é\\n'.repeat(5000) + 'last\\n')"],
      { timeoutMs: 10_000, onStderrLine }
    )
    await collect(rg.lines)

    const { stderr } = await rg.result
    expect(stderr).toBe(('real error\n' + 'é\n'.repeat(5000)).slice(0, 8 * 1024))
    expect(onStderrLine).toHaveBeenLastCalledWith('last')
  })

  it('drops an unterminated stderr fragment after a timeout', async () => {
    const onStderrLine = vi.fn()
    const rg = await streamRipgrep(['-e', "process.stderr.write('complete\\npartial'); setTimeout(() => {}, 60_000)"], {
      timeoutMs: 500,
      onStderrLine
    })
    await collect(rg.lines)

    expect(await rg.result).toMatchObject({ timedOut: true, stderr: 'complete\n' })
    expect(onStderrLine.mock.calls).toEqual([['complete']])
  })
})
