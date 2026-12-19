import { appendFile, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createJsonlTail, startPolling } from '../jsonlTail'

const notStopped = () => false

describe('createJsonlTail', () => {
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-tail-test-'))
    file = path.join(dir, 'log.jsonl')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function collect(tail: ReturnType<typeof createJsonlTail>, isStopped = notStopped): Promise<string[]> {
    const lines: string[] = []
    await tail.readNewLines(file, (batch) => lines.push(...batch), isStopped)
    return lines
  }

  it('emits only complete lines, holding a partial line until its newline arrives', async () => {
    const tail = createJsonlTail()
    await writeFile(file, '{"a":1}\r\n\n{"b":')
    expect(await collect(tail)).toEqual(['{"a":1}'])

    await appendFile(file, '2}\n')
    expect(await collect(tail)).toEqual(['{"b":2}'])
    expect(await collect(tail)).toEqual([])
  })

  it('joins a multibyte character split across two appends', async () => {
    const tail = createJsonlTail()
    const han = Buffer.from('中')
    await writeFile(file, Buffer.concat([Buffer.from('{"t":"'), han.subarray(0, 2)]))
    expect(await collect(tail)).toEqual([])

    await appendFile(file, Buffer.concat([han.subarray(2), Buffer.from('"}\n')]))
    expect(await collect(tail)).toEqual(['{"t":"中"}'])
  })

  it('restarts cleanly after truncation even with half a multibyte character buffered', async () => {
    const tail = createJsonlTail()
    await writeFile(file, Buffer.concat([Buffer.from('{"a":1}\n'), Buffer.from('中').subarray(0, 2)]))
    expect(await collect(tail)).toEqual(['{"a":1}'])

    await truncate(file, 0)
    await appendFile(file, '{"b":2}\n')
    expect(await collect(tail)).toEqual(['{"b":2}'])
  })

  it('reads nothing while the file is missing and picks it up once created', async () => {
    const tail = createJsonlTail()
    expect(await collect(tail)).toEqual([])

    await writeFile(file, '{"a":1}\n')
    expect(await collect(tail)).toEqual(['{"a":1}'])
  })

  it('does not emit once stopped', async () => {
    const tail = createJsonlTail()
    await writeFile(file, '{"a":1}\n')
    expect(await collect(tail, () => true)).toEqual([])
  })
})

describe('startPolling', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('never overlaps ticks, reruns once for ticks requested mid-run, and stops on dispose', async () => {
    let release: () => void = () => {}
    let active = 0
    let maxActive = 0
    const tick = vi.fn(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise<void>((resolve) => {
        release = resolve
      })
      active -= 1
    })

    const stop = startPolling(tick, 10)
    expect(tick).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(35)
    expect(tick).toHaveBeenCalledTimes(1)

    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(tick).toHaveBeenCalledTimes(2)
    expect(maxActive).toBe(1)

    stop()
    release()
    await vi.advanceTimersByTimeAsync(50)
    expect(tick).toHaveBeenCalledTimes(2)
  })

  it('keeps polling after a tick throws', async () => {
    const tick = vi.fn().mockRejectedValueOnce(new Error('ENOENT')).mockResolvedValue(undefined)
    const stop = startPolling(tick, 10)
    await vi.advanceTimersByTimeAsync(25)
    expect(tick.mock.calls.length).toBeGreaterThanOrEqual(3)
    stop()
  })
})
