import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchTextVerified,
  rankMirrorsBySpeed,
  resumablePartialBytesSync,
  streamToFileVerified,
  withMirrorFallback,
  writeFileAtomic
} from '../downloadEngine'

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

  it('throws the last mirror error once every mirror has failed', async () => {
    const attempt = vi.fn(async (url: string) => {
      throw new Error(`failed ${url}`)
    })

    await expect(withMirrorFallback(['a', 'b'], signal, 'fixture', attempt)).rejects.toThrow('failed b')
    expect(attempt).toHaveBeenCalledTimes(2)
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

describe('parallel Range downloads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    workDir = mkdtempSync(path.join(tmpdir(), 'download-engine-range-test-'))
  })

  afterEach(() => rmSync(workDir, { recursive: true, force: true }))

  async function sha256Of(buf: Buffer): Promise<string> {
    const { createHash } = await import('node:crypto')
    return createHash('sha256').update(buf).digest('hex')
  }

  function partialResponse(data: Buffer, start: number, end: number, total: number, delayMs = 0) {
    const slice = data.subarray(start, end + 1)
    return {
      ok: true,
      status: 206,
      headers: {
        get: (h: string) => {
          if (h.toLowerCase() === 'content-range') return `bytes ${start}-${end}/${total}`
          if (h.toLowerCase() === 'content-length') return String(slice.length)
          return null
        }
      },
      body: new ReadableStream<Uint8Array>({
        async start(controller) {
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
          controller.enqueue(slice)
          controller.close()
        }
      })
    }
  }

  it('downloads 206 Range chunks concurrently out-of-order, verifies sha256, and leaves no tmp files', async () => {
    const big = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ')
    const digest = await sha256Of(big)
    const rangeHeaders: string[] = []

    vi.mocked(net.fetch).mockImplementation((async (_input: unknown, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      rangeHeaders.push(range)
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
      const start = Number(m[1])
      const end = Number(m[2])
      // Delay earlier middle chunk so later chunks finish out-of-order.
      const delayMs = start === 16 ? 25 : 0
      return partialResponse(big, start, end, big.length, delayMs)
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'model.gguf')
    const fractions: number[] = []
    let bytesTransferred = 0
    let verifyingCalled = false
    await streamToFileVerified('https://mirror/model.gguf', dest, {
      sha256: digest,
      sizeBytes: big.length,
      signal: new AbortController().signal,
      rangeOptions: { minBytes: 32, chunkBytes: 16, concurrency: 3 },
      onBytes: (delta) => {
        expect(verifyingCalled).toBe(false)
        bytesTransferred += delta
      },
      onVerifying: () => {
        verifyingCalled = true
      },
      onProgress: (f) => fractions.push(f)
    })

    expect(bytesTransferred).toBe(big.length)
    expect(verifyingCalled).toBe(true)

    expect(rangeHeaders[0]).toBe('bytes=0-15')
    expect(rangeHeaders.length).toBeGreaterThan(1)
    expect(readFileSync(dest)).toEqual(big)
    expect(atomicTempFilesFor(dest)).toEqual([])
    expect(fractions).toEqual([...fractions].sort((a, b) => a - b))
    expect(fractions.at(-1)).toBe(1)
  })

  it('falls back seamlessly to a single stream on 200 OK with only one request', async () => {
    const big = Buffer.from('server-ignores-range-header-payload-1234567890')
    const digest = await sha256Of(big)

    vi.mocked(net.fetch).mockImplementation((async () => ({
      ...streamResponse(big),
      status: 200
    })) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'fallback.gguf')
    await streamToFileVerified('https://mirror/fallback.gguf', dest, {
      sha256: digest,
      sizeBytes: big.length,
      signal: new AbortController().signal,
      rangeOptions: { minBytes: 16, chunkBytes: 8, concurrency: 3 }
    })

    expect(net.fetch).toHaveBeenCalledTimes(1)
    expect(readFileSync(dest)).toEqual(big)
    expect(atomicTempFilesFor(dest)).toEqual([])
  })

  it('retries a failed Range chunk without failing the whole download', async () => {
    const big = Buffer.from('chunk-retry-fixture-data-0123456789abcdef')
    const digest = await sha256Of(big)
    let failedSecondChunkOnce = false

    vi.mocked(net.fetch).mockImplementation((async (_input: unknown, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
      const start = Number(m[1])
      const end = Number(m[2])
      if (start === 10 && !failedSecondChunkOnce) {
        failedSecondChunkOnce = true
        return { ok: false, status: 503, body: null, headers: { get: () => null } }
      }
      return partialResponse(big, start, end, big.length)
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'retry.gguf')
    await streamToFileVerified('https://mirror/retry.gguf', dest, {
      sha256: digest,
      sizeBytes: big.length,
      signal: new AbortController().signal,
      rangeOptions: { minBytes: 16, chunkBytes: 10, concurrency: 2, maxChunkRetries: 2 }
    })

    expect(failedSecondChunkOnce).toBe(true)
    expect(readFileSync(dest)).toEqual(big)
  })

  it('rejects a corrupted parallel Range payload and removes temp artifacts', async () => {
    const big = Buffer.from('corrupted-range-payload-fixture-0123456789')
    vi.mocked(net.fetch).mockImplementation((async (_input: unknown, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
      return partialResponse(big, Number(m[1]), Number(m[2]), big.length)
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'corrupt.gguf')
    await expect(
      streamToFileVerified('https://mirror/corrupt.gguf', dest, {
        sha256: '0'.repeat(64),
        sizeBytes: big.length,
        signal: new AbortController().signal,
        rangeOptions: { minBytes: 16, chunkBytes: 10, concurrency: 2 }
      })
    ).rejects.toThrow('sha256 mismatch')

    expect(existsSync(dest)).toBe(false)
    expect(atomicTempFilesFor(dest)).toEqual([])
    expect(existsSync(`${dest}.part`)).toBe(false)
    expect(existsSync(`${dest}.part.json`)).toBe(false)
  })

  it('preserves .part/.part.json when aborted mid-Range and resumes remaining chunks without re-fetching', async () => {
    const big = Buffer.from('abort-range-resume-fixture-0123456789abcdefghij')
    const digest = await sha256Of(big)
    const controller = new AbortController()
    const firstAttemptRanges: string[] = []

    vi.mocked(net.fetch).mockImplementation((async (_input: unknown, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      firstAttemptRanges.push(range)
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
      const start = Number(m[1])
      const end = Number(m[2])
      if (start > 0) {
        controller.abort(new Error('user cancelled'))
        throw new Error('user cancelled')
      }
      return partialResponse(big, start, end, big.length)
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'resumed.gguf')
    await expect(
      streamToFileVerified('https://mirror/resumed.gguf', dest, {
        sha256: digest,
        sizeBytes: big.length,
        signal: controller.signal,
        rangeOptions: { minBytes: 16, chunkBytes: 10, concurrency: 1 }
      })
    ).rejects.toThrow('user cancelled')

    expect(existsSync(dest)).toBe(false)
    expect(existsSync(`${dest}.part`)).toBe(true)
    expect(existsSync(`${dest}.part.json`)).toBe(true)
    expect(firstAttemptRanges).toEqual(['bytes=0-9', 'bytes=10-19'])

    const resumedRanges: string[] = []
    vi.mocked(net.fetch).mockImplementation((async (_input: unknown, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      resumedRanges.push(range)
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
      return partialResponse(big, Number(m[1]), Number(m[2]), big.length)
    }) as unknown as typeof net.fetch)

    await streamToFileVerified('https://mirror/resumed.gguf', dest, {
      sha256: digest,
      sizeBytes: big.length,
      signal: new AbortController().signal,
      rangeOptions: { minBytes: 16, chunkBytes: 10, concurrency: 2 }
    })

    expect(resumedRanges).not.toContain('bytes=0-9')
    expect(resumedRanges[0]).toBe('bytes=10-19')
    expect(readFileSync(dest)).toEqual(big)
    expect(existsSync(`${dest}.part`)).toBe(false)
    expect(existsSync(`${dest}.part.json`)).toBe(false)
  })

  it('resumes completed chunks when switching mirrors through withMirrorFallback', async () => {
    const big = Buffer.from('mirror-switch-resume-fixture-0123456789ABCDEF')
    const digest = await sha256Of(big)
    const mirror2Ranges: string[] = []

    vi.mocked(net.fetch).mockImplementation((async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
      const start = Number(m[1])
      const end = Number(m[2])
      if (url.includes('mirror1')) {
        if (start === 0) return partialResponse(big, start, end, big.length)
        return { ok: false, status: 503, body: null, headers: { get: () => null } }
      }
      mirror2Ranges.push(range)
      return partialResponse(big, start, end, big.length)
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'switch.gguf')
    await withMirrorFallback(
      ['https://mirror1/f.gguf', 'https://mirror2/f.gguf'],
      new AbortController().signal,
      'f',
      (u) =>
        streamToFileVerified(u, dest, {
          sha256: digest,
          sizeBytes: big.length,
          signal: new AbortController().signal,
          rangeOptions: { minBytes: 16, chunkBytes: 12, concurrency: 1, maxChunkRetries: 0 }
        })
    )

    expect(mirror2Ranges[0]).toBe('bytes=12-23')
    expect(mirror2Ranges).not.toContain('bytes=0-11')
    expect(readFileSync(dest)).toEqual(big)
  })

  it('aborts a stalled single-stream download (including underlying net.fetch signal) and switches to the next mirror', async () => {
    const payload = Buffer.from('single-stream-stall-recovery-fixture')
    const digest = await sha256Of(payload)
    let stalledFetchSignal: AbortSignal | undefined

    vi.mocked(net.fetch).mockImplementation((async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('stalled')) {
        stalledFetchSignal = init?.signal ?? undefined
        return {
          ok: true,
          headers: { get: () => null },
          body: new ReadableStream<Uint8Array>({
            start() {
              // Keep stream open without sending bytes to trigger stallTimeoutMs.
            }
          })
        }
      }
      return streamResponse(payload)
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'stalled.bin')
    await withMirrorFallback(
      ['https://stalled.example/file.bin', 'https://healthy.example/file.bin'],
      new AbortController().signal,
      'stalled',
      (url) =>
        streamToFileVerified(url, dest, {
          sha256: digest,
          signal: new AbortController().signal,
          stallTimeoutMs: 30
        })
    )

    expect(stalledFetchSignal?.aborted).toBe(true)
    expect(readFileSync(dest)).toEqual(payload)
    expect(atomicTempFilesFor(dest)).toEqual([])
  })

  it('aborts a stalled Range chunk even when stream read/cancel never settles, retries it, and finishes cleanly', async () => {
    const big = Buffer.from('range-chunk-wedged-read-recovery-0123456789abcdef')
    const digest = await sha256Of(big)
    let stalledChunkAttempts = 0
    let stalledChunkSignal: AbortSignal | undefined

    vi.mocked(net.fetch).mockImplementation((async (_input: unknown, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
      const start = Number(m[1])
      const end = Number(m[2])
      if (start === 10 && stalledChunkAttempts === 0) {
        stalledChunkAttempts += 1
        stalledChunkSignal = init?.signal ?? undefined
        return {
          ok: true,
          status: 206,
          headers: {
            get: (h: string) =>
              h.toLowerCase() === 'content-range'
                ? `bytes ${start}-${end}/${big.length}`
                : h.toLowerCase() === 'content-length'
                  ? String(end - start + 1)
                  : null
          },
          // Emulate Chromium CLOSE-WAIT: cancel() does not immediately reject a wedged read().
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(big.subarray(start, start + 2))
            }
          })
        }
      }
      return partialResponse(big, start, end, big.length)
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'wedged-range.gguf')
    await streamToFileVerified('https://mirror/wedged-range.gguf', dest, {
      sha256: digest,
      sizeBytes: big.length,
      signal: new AbortController().signal,
      stallTimeoutMs: 25,
      rangeOptions: { minBytes: 16, chunkBytes: 10, concurrency: 2, maxChunkRetries: 1 }
    })

    expect(stalledChunkAttempts).toBe(1)
    expect(stalledChunkSignal?.aborted).toBe(true)
    expect(readFileSync(dest)).toEqual(big)
    expect(atomicTempFilesFor(dest)).toEqual([])
  })

  it('reuses resolved redirect URLs for Range chunks and refreshes from the base URL if the signed URL expires', async () => {
    const big = Buffer.from('redirect-url-reuse-and-refresh-0123456789abcdef')
    const digest = await sha256Of(big)
    const seenUrls: string[] = []
    let rejectedCdnOnce = false

    vi.mocked(net.fetch).mockImplementation((async (input: unknown, init?: RequestInit) => {
      const reqUrl = String(input)
      seenUrls.push(reqUrl)
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
      const start = Number(m[1])
      const end = Number(m[2])
      if (start === 20 && reqUrl.startsWith('https://cdn.example/') && !rejectedCdnOnce) {
        rejectedCdnOnce = true
        return { ok: false, status: 403, body: null, headers: { get: () => null } }
      }
      const res = partialResponse(big, start, end, big.length)
      return {
        ...res,
        url: reqUrl === 'https://origin.example/model.gguf' ? 'https://cdn.example/signed?token=fresh' : reqUrl
      }
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'redirect-reuse.gguf')
    await streamToFileVerified('https://origin.example/model.gguf', dest, {
      sha256: digest,
      sizeBytes: big.length,
      signal: new AbortController().signal,
      rangeOptions: { minBytes: 16, chunkBytes: 10, concurrency: 1, maxChunkRetries: 1 }
    })

    expect(seenUrls[0]).toBe('https://origin.example/model.gguf')
    expect(seenUrls[1]).toBe('https://cdn.example/signed?token=fresh')
    expect(rejectedCdnOnce).toBe(true)
    expect(seenUrls).toContain('https://origin.example/model.gguf')
    expect(readFileSync(dest)).toEqual(big)
  })

  it('aborts sibling Range workers immediately when one chunk fails terminally and preserves the terminal error', async () => {
    const big = Buffer.from('sibling-abort-on-terminal-failure-0123456789abcdef')
    const digest = await sha256Of(big)
    let siblingAborted = false

    vi.mocked(net.fetch).mockImplementation((async (_input: unknown, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
      const start = Number(m[1])
      const end = Number(m[2])
      if (start === 0) return partialResponse(big, start, end, big.length)
      if (start === 10) {
        return { ok: false, status: 503, body: null, headers: { get: () => null } }
      }
      // Sibling stalls waiting for response headers until aborted by chunk 1's terminal failure.
      return new Promise((_, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            siblingAborted = true
            reject(init.signal?.reason ?? new Error('aborted'))
          },
          { once: true }
        )
      })
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'abort-siblings.gguf')
    await expect(
      streamToFileVerified('https://mirror/abort-siblings.gguf', dest, {
        sha256: digest,
        sizeBytes: big.length,
        signal: new AbortController().signal,
        stallTimeoutMs: 5000,
        rangeOptions: { minBytes: 16, chunkBytes: 10, concurrency: 3, maxChunkRetries: 0 }
      })
    ).rejects.toThrow('HTTP 503 for chunk 1')

    expect(siblingAborted).toBe(true)
  })

  it('aborts a fetch whose response headers stall beyond stallTimeoutMs', async () => {
    const payload = Buffer.from('header-timeout-recovery-fixture')
    const digest = await sha256Of(payload)

    vi.mocked(net.fetch).mockImplementation((async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('stalled-headers')) {
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      }
      return streamResponse(payload)
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'header-timeout.bin')
    await withMirrorFallback(
      ['https://stalled-headers.example/file.bin', 'https://healthy.example/file.bin'],
      new AbortController().signal,
      'header-timeout',
      (url) =>
        streamToFileVerified(url, dest, {
          sha256: digest,
          signal: new AbortController().signal,
          stallTimeoutMs: 25
        })
    )

    expect(readFileSync(dest)).toEqual(payload)
  })

  it('recovers from a poisoned resumed chunk on mirror fallback by retrying fresh once', async () => {
    const valid = Buffer.from('clean-mirror-payload-0123456789abcdefghij')
    const poisoned = Buffer.from(`BAD_CHUNK!${valid.subarray(10).toString()}`)
    const digest = await sha256Of(valid)
    const onDiscardPartial = vi.fn(async () => {})
    const mirror2Ranges: string[] = []

    vi.mocked(net.fetch).mockImplementation((async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!
      const start = Number(m[1])
      const end = Number(m[2])
      if (url.includes('mirror1')) {
        if (start === 0) return partialResponse(poisoned, start, end, valid.length)
        return { ok: false, status: 503, body: null, headers: { get: () => null } }
      }
      mirror2Ranges.push(range)
      return partialResponse(valid, start, end, valid.length)
    }) as unknown as typeof net.fetch)

    const dest = path.join(workDir, 'poison.gguf')
    await withMirrorFallback(
      ['https://mirror1/f.gguf', 'https://mirror2/f.gguf'],
      new AbortController().signal,
      'poison',
      (url) =>
        streamToFileVerified(url, dest, {
          sha256: digest,
          sizeBytes: valid.length,
          signal: new AbortController().signal,
          onDiscardPartial,
          rangeOptions: { minBytes: 16, chunkBytes: 10, concurrency: 1, maxChunkRetries: 0 }
        })
    )

    expect(onDiscardPartial).toHaveBeenCalledOnce()
    // First attempt on mirror2 skipped chunk 0; fresh retry re-fetched chunk 0..end.
    expect(mirror2Ranges[0]).toBe('bytes=10-19')
    expect(mirror2Ranges).toContain('bytes=0-9')
    expect(readFileSync(dest)).toEqual(valid)
  })

  it('rechecks space via onDiscardPartial after deleting .part on a 200 OK fallback and cancels the stream on ENOSPC', async () => {
    const payload = Buffer.from('fallback-200-after-partial-0123456789abcd')
    const digest = await sha256Of(payload)
    const dest = path.join(workDir, 'fallback-enospc.gguf')
    writeFileSync(`${dest}.part`, Buffer.alloc(payload.length))
    writeFileSync(
      `${dest}.part.json`,
      JSON.stringify({ sha256: digest, total: payload.length, chunkBytes: 10, completed: [0] })
    )

    let bodyCancelled = false
    vi.mocked(net.fetch).mockImplementation((async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: new ReadableStream<Uint8Array>({
        cancel() {
          bodyCancelled = true
        }
      })
    })) as unknown as typeof net.fetch)

    const onDiscardPartial = vi.fn(async () => {
      // `.part` must already be removed before re-checking free space.
      expect(existsSync(`${dest}.part`)).toBe(false)
      expect(existsSync(`${dest}.part.json`)).toBe(false)
      throw Object.assign(new Error('Insufficient disk space'), { code: 'ENOSPC' })
    })

    await expect(
      streamToFileVerified('https://mirror/fallback.gguf', dest, {
        sha256: digest,
        sizeBytes: payload.length,
        signal: new AbortController().signal,
        onDiscardPartial,
        rangeOptions: { minBytes: 16, chunkBytes: 10, concurrency: 2 }
      })
    ).rejects.toMatchObject({ code: 'ENOSPC' })

    expect(onDiscardPartial).toHaveBeenCalledOnce()
    expect(bodyCancelled).toBe(true)
  })
})

describe('resumablePartialBytesSync', () => {
  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), 'resume-bytes-test-'))
  })

  afterEach(() => rmSync(workDir, { recursive: true, force: true }))

  it('counts completed chunks when metadata matches and returns 0 on mismatch or corruption', () => {
    const dest = path.join(workDir, 'model.gguf')
    const sha = 'a'.repeat(64)
    const chunkBytes = 1024
    const total = 2500
    writeFileSync(`${dest}.part`, Buffer.alloc(total))
    writeFileSync(`${dest}.part.json`, JSON.stringify({ sha256: sha, total, chunkBytes, completed: [0, 2, 2] }))

    // Chunk 0 = 1024 bytes, chunk 2 (tail) = 2500 - 2048 = 452 bytes; duplicate index deduplicated.
    expect(resumablePartialBytesSync(dest, sha, chunkBytes)).toBe(1476)
    expect(resumablePartialBytesSync(dest, 'b'.repeat(64), chunkBytes)).toBe(0)

    writeFileSync(`${dest}.part`, Buffer.alloc(total - 1))
    expect(resumablePartialBytesSync(dest, sha, chunkBytes)).toBe(0)

    writeFileSync(`${dest}.part.json`, '{corrupt')
    expect(resumablePartialBytesSync(dest, sha, chunkBytes)).toBe(0)
  })
})

describe('rankMirrorsBySpeed', () => {
  beforeEach(() => vi.clearAllMocks())

  it('ranks faster healthy mirrors first and keeps failed mirrors at the end', async () => {
    vi.mocked(net.fetch).mockImplementation((async (input: unknown) => {
      const url = String(input)
      if (url.includes('dead')) throw new Error('ECONNREFUSED')
      const delayMs = url.includes('slow') ? 45 : 2
      return {
        ok: true,
        status: 206,
        headers: { get: () => null },
        body: new ReadableStream<Uint8Array>({
          async start(controller) {
            await new Promise((r) => setTimeout(r, delayMs))
            controller.enqueue(new Uint8Array(256))
            controller.close()
          }
        })
      }
    }) as unknown as typeof net.fetch)

    const ranked = await rankMirrorsBySpeed(
      ['https://dead.example/f', 'https://slow.example/f', 'https://fast.example/f'],
      new AbortController().signal,
      { probeBytes: 256, timeoutMs: 2000, graceMs: 1000 }
    )

    expect(ranked[0]).toBe('https://fast.example/f')
    expect(ranked[1]).toBe('https://slow.example/f')
    expect(ranked[2]).toBe('https://dead.example/f')
  })

  it('propagates caller abort without returning stale mirror ordering', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))

    await expect(rankMirrorsBySpeed(['https://a.example/f', 'https://b.example/f'], controller.signal)).rejects.toThrow(
      'cancelled'
    )
  })

  it('ranks mirrors by body transfer throughput rather than handshake TTFB', async () => {
    vi.mocked(net.fetch).mockImplementation((async (input: unknown) => {
      const url = String(input)
      // fast-body has higher TTFB (50ms) but streams body immediately; slow-body responds immediately but streams slowly (60ms).
      const headerDelayMs = url.includes('fast-body') ? 50 : 2
      const bodyDelayMs = url.includes('fast-body') ? 1 : 60
      await new Promise((r) => setTimeout(r, headerDelayMs))
      return {
        ok: true,
        status: 206,
        headers: { get: () => null },
        body: new ReadableStream<Uint8Array>({
          async start(controller) {
            await new Promise((r) => setTimeout(r, bodyDelayMs))
            controller.enqueue(new Uint8Array(256))
            controller.close()
          }
        })
      }
    }) as unknown as typeof net.fetch)

    const ranked = await rankMirrorsBySpeed(
      ['https://slow-body.example/f', 'https://fast-body.example/f'],
      new AbortController().signal,
      { probeBytes: 256, timeoutMs: 2000, graceMs: 1000 }
    )

    expect(ranked[0]).toBe('https://fast-body.example/f')
  })
})
