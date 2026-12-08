import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchTextVerified,
  rankMirrorsBySpeed,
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
    await streamToFileVerified('https://mirror/model.gguf', dest, {
      sha256: digest,
      sizeBytes: big.length,
      signal: new AbortController().signal,
      rangeOptions: { minBytes: 32, chunkBytes: 16, concurrency: 3 },
      onProgress: (f) => fractions.push(f)
    })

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

  it('aborts a stalled single-stream download and switches to the next mirror', async () => {
    const payload = Buffer.from('single-stream-stall-recovery-fixture')
    const digest = await sha256Of(payload)

    vi.mocked(net.fetch).mockImplementation((async (input: unknown) => {
      if (String(input).includes('stalled')) {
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

    expect(readFileSync(dest)).toEqual(payload)
    expect(atomicTempFilesFor(dest)).toEqual([])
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
})
