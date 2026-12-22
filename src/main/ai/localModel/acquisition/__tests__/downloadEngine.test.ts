import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as FileUtils from '@main/utils/file'

import {
  DOWNLOAD_IDLE_TIMEOUT_MS,
  fetchTextVerified,
  streamToFileVerified,
  withMirrorFallback,
  writeFileAtomic
} from '../downloadEngine'

let beforeCommitHook: (() => Promise<void>) | undefined

vi.mock('@main/utils/file', async (importOriginal) => {
  const actual = await importOriginal<typeof FileUtils>()
  return {
    ...actual,
    createPreparedAtomicWriteStream: (
      target: Parameters<typeof actual.createPreparedAtomicWriteStream>[0],
      onFinish: Parameters<typeof actual.createPreparedAtomicWriteStream>[1]
    ) =>
      actual.createPreparedAtomicWriteStream(target, async (prepared) => {
        if (beforeCommitHook) {
          await beforeCommitHook()
        }
        await onFinish(prepared)
      })
  }
})

const PAYLOAD = Buffer.from('local-model-download-engine-fixture')
// printf 'local-model-download-engine-fixture' | shasum -a 256
const PAYLOAD_SHA256 = 'e1ae4b3d3c1eb0f9a2c3ca6b0b0ea4b8ef2ec2b8e5c1cd39fdbbf0b8cd0a37a9'

let workDir: string

function streamResponse(content: Buffer) {
  return {
    ok: true,
    headers: { get: (h: string) => (h === 'content-length' ? String(content.length) : null) },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(content)
        controller.close()
      }
    })
  }
}

function textResponse(content: Buffer) {
  // Copy out of Buffer's pooled allocation — slicing its shared `buffer` from 0 would
  // hand back a different region entirely.
  return { ok: true, arrayBuffer: async () => new Uint8Array(content).buffer }
}

/** The real digest of PAYLOAD, computed the same way the engine does. */
async function payloadSha256(): Promise<string> {
  const { createHash } = await import('node:crypto')
  return createHash('sha256').update(PAYLOAD).digest('hex')
}

function atomicTempFilesFor(dest: string): string[] {
  return readdirSync(path.dirname(dest)).filter((entry) => entry.startsWith(`${path.basename(dest)}.tmp-`))
}

describe('withMirrorFallback', () => {
  const signal = new AbortController().signal

  it('returns the first mirror that succeeds without trying the rest', async () => {
    const attempt = vi.fn(async (url: string) => url)

    const result = await withMirrorFallback(['a', 'b'], signal, 'fixture', attempt)

    expect(result).toBe('a')
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('moves to the next mirror when one fails, and returns its result', async () => {
    const attempt = vi.fn(async (url: string) => {
      if (url === 'a') throw new Error('unreachable')
      return url
    })

    await expect(withMirrorFallback(['a', 'b'], signal, 'fixture', attempt)).resolves.toBe('b')
    expect(attempt).toHaveBeenCalledTimes(2)
  })

  it('reports every failed source without exposing credentials or raw network messages', async () => {
    const urls = ['https://user:secret@github.com/file?token=secret', 'https://mirror.test/file#secret']
    vi.mocked(net.fetch)
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockRejectedValueOnce(new Error('net::ERR_ADDRESS_INVALID https://cdn.test/?secret /Users/private'))
    const download = withMirrorFallback(urls, signal, 'fixture', (url) =>
      fetchTextVerified(url, { signal, sha256: PAYLOAD_SHA256 })
    )
    await expect(download).rejects.toMatchObject({
      target: 'fixture',
      attempts: [
        { url: 'https://github.com/file', status: 404, reason: 'HTTP 404' },
        { url: 'https://mirror.test/file', reason: 'net::ERR_ADDRESS_INVALID' }
      ]
    })
    await expect(download).rejects.toThrow(/HTTP 404.*github.com.*ERR_ADDRESS_INVALID.*mirror.test/)
    await expect(download).rejects.not.toThrow(/secret|private/)
  })

  it('stops at the first attempt once the download is aborted, instead of re-issuing it per mirror', async () => {
    const controller = new AbortController()
    const attempt = vi.fn(async () => {
      controller.abort()
      throw new Error('aborted')
    })

    await expect(withMirrorFallback(['a', 'b', 'c'], controller.signal, 'fixture', attempt)).rejects.toThrow('aborted')
    expect(attempt).toHaveBeenCalledTimes(1)
  })
})

describe('streamToFileVerified', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    workDir = mkdtempSync(path.join(tmpdir(), 'download-engine-test-'))
  })

  afterEach(() => rmSync(workDir, { recursive: true, force: true }))

  it('writes the file once the digest matches, creating missing parent directories', async () => {
    vi.mocked(net.fetch).mockImplementation((async () => streamResponse(PAYLOAD)) as unknown as typeof net.fetch)
    const dest = path.join(workDir, 'nested', 'weights.onnx')

    await streamToFileVerified('https://mirror/weights.onnx', dest, {
      sha256: await payloadSha256(),
      signal: new AbortController().signal
    })

    expect(readFileSync(dest)).toEqual(PAYLOAD)
    expect(atomicTempFilesFor(dest)).toEqual([])
  })

  it('replaces an existing target with the verified bytes', async () => {
    vi.mocked(net.fetch).mockImplementation((async () => streamResponse(PAYLOAD)) as unknown as typeof net.fetch)
    const dest = path.join(workDir, 'weights.onnx')
    writeFileSync(dest, 'undersized')

    await streamToFileVerified('https://mirror/weights.onnx', dest, {
      sha256: await payloadSha256(),
      signal: new AbortController().signal
    })

    expect(readFileSync(dest)).toEqual(PAYLOAD)
    expect(atomicTempFilesFor(dest)).toEqual([])
  })

  it('rejects a body whose digest does not match and leaves nothing behind', async () => {
    vi.mocked(net.fetch).mockImplementation((async () =>
      streamResponse(Buffer.from('corrupted'))) as unknown as typeof net.fetch)
    const dest = path.join(workDir, 'weights.onnx')

    await expect(
      streamToFileVerified('https://mirror/weights.onnx', dest, {
        sha256: await payloadSha256(),
        signal: new AbortController().signal
      })
    ).rejects.toThrow('sha256 mismatch')

    // Neither the final file nor the staging file may survive: a leftover would read as
    // an installed model on the next scan.
    expect(existsSync(dest)).toBe(false)
    expect(atomicTempFilesFor(dest)).toEqual([])
  })

  it('rejects a non-OK response without writing anything', async () => {
    vi.mocked(net.fetch).mockImplementation((async () => ({
      ok: false,
      status: 404,
      body: null,
      headers: { get: () => null }
    })) as unknown as typeof net.fetch)
    const dest = path.join(workDir, 'weights.onnx')

    await expect(
      streamToFileVerified('https://mirror/weights.onnx', dest, {
        sha256: PAYLOAD_SHA256,
        signal: new AbortController().signal
      })
    ).rejects.toThrow('HTTP 404')

    expect(existsSync(dest)).toBe(false)
  })

  it('reports progress ending at a full bar', async () => {
    vi.mocked(net.fetch).mockImplementation((async () => streamResponse(PAYLOAD)) as unknown as typeof net.fetch)
    const fractions: number[] = []

    await streamToFileVerified('https://mirror/weights.onnx', path.join(workDir, 'w.onnx'), {
      sha256: await payloadSha256(),
      signal: new AbortController().signal,
      onProgress: (fraction) => fractions.push(fraction)
    })

    expect(fractions.at(-1)).toBe(1)
    expect(fractions.every((fraction) => fraction >= 0 && fraction <= 1)).toBe(true)
  })

  describe('idle stall timeout', () => {
    afterEach(() => vi.useRealTimers())

    it('falls back to the next mirror when response headers stall', async () => {
      vi.useFakeTimers()
      const sha256 = await payloadSha256()
      const dest = path.join(workDir, 'weights.onnx')
      const requested: string[] = []
      let markStalled!: () => void
      const stalled = new Promise<void>((resolve) => {
        markStalled = resolve
      })
      vi.mocked(net.fetch).mockImplementation(async (input, init) => {
        const url = String(input)
        requested.push(url)
        if (url === 'https://stalled.test/weights.onnx') {
          markStalled()
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), {
              once: true
            })
          })
        }
        return streamResponse(PAYLOAD) as unknown as Response
      })

      const signal = new AbortController().signal
      const download = withMirrorFallback(
        ['https://stalled.test/weights.onnx', 'https://healthy.test/weights.onnx'],
        signal,
        'fixture',
        (url) => streamToFileVerified(url, dest, { sha256, signal })
      )

      await stalled
      await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_TIMEOUT_MS)
      await download

      expect(requested).toEqual(['https://stalled.test/weights.onnx', 'https://healthy.test/weights.onnx'])
      expect(readFileSync(dest)).toEqual(PAYLOAD)
    })

    it('falls back and cleans up the temp file when the response body stalls mid-stream', async () => {
      vi.useFakeTimers()
      const sha256 = await payloadSha256()
      const dest = path.join(workDir, 'weights.onnx')
      const firstHalf = PAYLOAD.subarray(0, 8)
      let markFirstChunk!: () => void
      const firstChunk = new Promise<void>((resolve) => {
        markFirstChunk = resolve
      })
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        if (String(input) === 'https://stalled.test/weights.onnx') {
          return {
            ok: true,
            headers: { get: () => String(PAYLOAD.length) },
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(firstHalf)
              }
            })
          } as unknown as Response
        }
        return streamResponse(PAYLOAD) as unknown as Response
      })

      const signal = new AbortController().signal
      const download = withMirrorFallback(
        ['https://stalled.test/weights.onnx', 'https://healthy.test/weights.onnx'],
        signal,
        'fixture',
        (url) =>
          streamToFileVerified(url, dest, {
            sha256,
            signal,
            onProgress: (fraction) => {
              if (fraction > 0) markFirstChunk()
            }
          })
      )

      await firstChunk
      await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_TIMEOUT_MS)
      await download

      expect(readFileSync(dest)).toEqual(PAYLOAD)
      expect(atomicTempFilesFor(dest)).toEqual([])
    })

    it('keeps downloading when chunks arrive within the idle window beyond one timeout interval', async () => {
      vi.useFakeTimers()
      const sha256 = await payloadSha256()
      const dest = path.join(workDir, 'weights.onnx')
      const part1 = PAYLOAD.subarray(0, 10)
      const part2 = PAYLOAD.subarray(10, 20)
      const part3 = PAYLOAD.subarray(20)
      const stepMs = DOWNLOAD_IDLE_TIMEOUT_MS - 10_000
      let streamController!: ReadableStreamDefaultController<Uint8Array>
      let markPart1!: () => void
      let markPart2!: () => void
      const seenPart1 = new Promise<void>((resolve) => {
        markPart1 = resolve
      })
      const seenPart2 = new Promise<void>((resolve) => {
        markPart2 = resolve
      })
      vi.mocked(net.fetch).mockImplementation((async () => ({
        ok: true,
        headers: { get: () => String(PAYLOAD.length) },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller
            controller.enqueue(part1)
          }
        })
      })) as unknown as typeof net.fetch)

      const download = streamToFileVerified('https://slow.test/weights.onnx', dest, {
        sha256,
        signal: new AbortController().signal,
        onProgress: (fraction) => {
          if (fraction >= part1.length / PAYLOAD.length) markPart1()
          if (fraction >= (part1.length + part2.length) / PAYLOAD.length) markPart2()
        }
      })

      await seenPart1
      await vi.advanceTimersByTimeAsync(stepMs)
      streamController.enqueue(part2)
      await seenPart2
      await vi.advanceTimersByTimeAsync(stepMs)
      streamController.enqueue(part3)
      streamController.close()
      await download

      expect(readFileSync(dest)).toEqual(PAYLOAD)
    })

    it('disarms the idle watchdog before local commit while keeping caller cancellation active', async () => {
      vi.useFakeTimers()
      const sha256 = await payloadSha256()
      const dest = path.join(workDir, 'slow-commit.onnx')
      let markInCommit!: () => void
      const inCommit = new Promise<void>((resolve) => {
        markInCommit = resolve
      })
      let releaseCommit!: () => void
      const commitGate = new Promise<void>((resolve) => {
        releaseCommit = resolve
      })
      let attemptSignal: AbortSignal | null | undefined
      beforeCommitHook = async () => {
        markInCommit()
        await commitGate
      }
      try {
        vi.mocked(net.fetch).mockImplementation(async (_input, init) => {
          attemptSignal = init?.signal
          return streamResponse(PAYLOAD) as unknown as Response
        })

        const caller = new AbortController()
        const download = streamToFileVerified('https://healthy.test/slow-commit.onnx', dest, {
          sha256,
          signal: caller.signal
        })

        await inCommit
        await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_TIMEOUT_MS * 2)
        expect(attemptSignal?.aborted).toBe(false)

        releaseCommit()
        await download
        expect(readFileSync(dest)).toEqual(PAYLOAD)

        // Verify caller abort still propagates into the attempt signal during a slow commit.
        let markInSecondCommit!: () => void
        const inSecondCommit = new Promise<void>((resolve) => {
          markInSecondCommit = resolve
        })
        let releaseSecondCommit!: () => void
        const secondCommitGate = new Promise<void>((resolve) => {
          releaseSecondCommit = resolve
        })
        let secondSignal: AbortSignal | null | undefined
        beforeCommitHook = async () => {
          markInSecondCommit()
          await secondCommitGate
        }
        vi.mocked(net.fetch).mockImplementation(async (_input, init) => {
          secondSignal = init?.signal
          return streamResponse(PAYLOAD) as unknown as Response
        })
        const secondCaller = new AbortController()
        const secondDest = path.join(workDir, 'cancelled-commit.onnx')
        const secondDownload = streamToFileVerified('https://healthy.test/cancelled-commit.onnx', secondDest, {
          sha256,
          signal: secondCaller.signal
        })
        await inSecondCommit
        secondCaller.abort(new Error('user cancelled'))
        expect(secondSignal?.aborted).toBe(true)
        releaseSecondCommit()
        await expect(secondDownload).rejects.toThrow()
      } finally {
        beforeCommitHook = undefined
      }
    })
  })
})

describe('fetchTextVerified', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns the body when the digest matches', async () => {
    vi.mocked(net.fetch).mockImplementation((async () => textResponse(PAYLOAD)) as unknown as typeof net.fetch)

    await expect(
      fetchTextVerified('https://mirror/inference.yml', {
        sha256: await payloadSha256(),
        signal: new AbortController().signal
      })
    ).resolves.toBe(PAYLOAD.toString('utf8'))
  })

  it('rejects a body whose digest does not match', async () => {
    vi.mocked(net.fetch).mockImplementation((async () =>
      textResponse(Buffer.from('an error page'))) as unknown as typeof net.fetch)

    await expect(
      fetchTextVerified('https://mirror/inference.yml', {
        sha256: await payloadSha256(),
        signal: new AbortController().signal
      })
    ).rejects.toThrow('sha256 mismatch')
  })

  it('reports net::ERR_TIMED_OUT and falls back when a mirror hangs before responding', async () => {
    vi.useFakeTimers()
    try {
      const sha256 = await payloadSha256()
      const requested: string[] = []
      let markStalled!: () => void
      let stalled = new Promise<void>((resolve) => {
        markStalled = resolve
      })
      vi.mocked(net.fetch).mockImplementation(async (input, init) => {
        const url = String(input)
        requested.push(url)
        if (url === 'https://stalled.test/config.json') {
          markStalled()
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true })
          })
        }
        return textResponse(PAYLOAD) as unknown as Response
      })

      const signal = new AbortController().signal
      const download = withMirrorFallback(
        ['https://stalled.test/config.json', 'https://healthy.test/config.json'],
        signal,
        'fixture',
        (url) => fetchTextVerified(url, { sha256, signal })
      )

      await stalled
      await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_TIMEOUT_MS)
      await expect(download).resolves.toBe(PAYLOAD.toString('utf8'))
      expect(requested).toEqual(['https://stalled.test/config.json', 'https://healthy.test/config.json'])

      stalled = new Promise<void>((resolve) => {
        markStalled = resolve
      })
      const allHung = withMirrorFallback(['https://stalled.test/config.json'], signal, 'fixture', (url) =>
        fetchTextVerified(url, { sha256, signal })
      )
      const expectation = expect(allHung).rejects.toMatchObject({
        target: 'fixture',
        attempts: [{ url: 'https://stalled.test/config.json', reason: 'net::ERR_TIMED_OUT' }]
      })
      await stalled
      await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_TIMEOUT_MS)
      await expectation
    } finally {
      vi.useRealTimers()
    }
  })

  it('renews the idle watchdog per chunk for slow text responses', async () => {
    vi.useFakeTimers()
    try {
      const sha256 = await payloadSha256()
      const part1 = PAYLOAD.subarray(0, 10)
      const part2 = PAYLOAD.subarray(10, 20)
      const part3 = PAYLOAD.subarray(20)
      const stepMs = DOWNLOAD_IDLE_TIMEOUT_MS - 10_000
      let streamController!: ReadableStreamDefaultController<Uint8Array>
      let pullCount = 0
      let notifyPulled!: () => void
      let pulled = new Promise<void>((resolve) => {
        notifyPulled = resolve
      })
      const resetPullWait = () => {
        pulled = new Promise<void>((resolve) => {
          notifyPulled = resolve
        })
      }

      vi.mocked(net.fetch).mockImplementation(
        async () =>
          ({
            ok: true,
            status: 200,
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                streamController = controller
              },
              pull() {
                pullCount++
                if (pullCount === 1) streamController.enqueue(part1)
                notifyPulled()
              }
            })
          }) as unknown as Response
      )

      const download = fetchTextVerified('https://slow.test/config.json', {
        sha256,
        signal: new AbortController().signal
      })

      await pulled
      resetPullWait()
      await vi.advanceTimersByTimeAsync(stepMs)
      streamController.enqueue(part2)
      await pulled
      await vi.advanceTimersByTimeAsync(stepMs)
      streamController.enqueue(part3)
      streamController.close()

      await expect(download).resolves.toBe(PAYLOAD.toString('utf8'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels unread error bodies and aborts the attempt signal on HTTP errors', async () => {
    const cancel = vi.fn(async () => {})
    let attemptSignal: AbortSignal | null | undefined
    vi.mocked(net.fetch).mockImplementation(async (_input, init) => {
      attemptSignal = init?.signal
      return {
        ok: false,
        status: 503,
        body: { cancel }
      } as unknown as Response
    })

    await expect(
      fetchTextVerified('https://unavailable.test/config.json', {
        sha256: PAYLOAD_SHA256,
        signal: new AbortController().signal
      })
    ).rejects.toThrow('HTTP 503')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(attemptSignal?.aborted).toBe(true)

    const streamCancel = vi.fn(async () => {})
    let streamSignal: AbortSignal | null | undefined
    vi.mocked(net.fetch).mockImplementation(async (_input, init) => {
      streamSignal = init?.signal
      return {
        ok: false,
        status: 503,
        body: { cancel: streamCancel }
      } as unknown as Response
    })

    await expect(
      streamToFileVerified('https://unavailable.test/weights.onnx', path.join(tmpdir(), 'unused-503.onnx'), {
        sha256: PAYLOAD_SHA256,
        signal: new AbortController().signal
      })
    ).rejects.toThrow('HTTP 503')
    expect(streamCancel).toHaveBeenCalledTimes(1)
    expect(streamSignal?.aborted).toBe(true)
  })
})

describe('writeFileAtomic', () => {
  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), 'download-engine-atomic-test-'))
  })

  afterEach(() => rmSync(workDir, { recursive: true, force: true }))

  it('writes through a temp file that does not survive', async () => {
    const dest = path.join(workDir, 'nested', 'dict.txt')

    await writeFileAtomic(dest, 'entries')

    expect(readFileSync(dest, 'utf8')).toBe('entries')
    expect(atomicTempFilesFor(dest)).toEqual([])
  })
})
