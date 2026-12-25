import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  decodeXorbChunks,
  decompressLz4Frame,
  downloadViaXet,
  isHuggingFaceResolveUrl,
  parseXetLinkHeaders,
  unshuffleBg4
} from '../xetDownload'

function makeXorbChunk(payload: Uint8Array, compType: 0 | 1 | 2, uncompressedLength = payload.length): Buffer {
  const header = Buffer.alloc(8)
  header[0] = 0
  header[1] = payload.length & 0xff
  header[2] = (payload.length >> 8) & 0xff
  header[3] = (payload.length >> 16) & 0xff
  header[4] = compType
  header[5] = uncompressedLength & 0xff
  header[6] = (uncompressedLength >> 8) & 0xff
  header[7] = (uncompressedLength >> 16) & 0xff
  return Buffer.concat([header, payload])
}

/** Wrap raw bytes in a valid LZ4 Frame using an uncompressed block flag. */
function makeUncompressedLz4Frame(raw: Uint8Array): Buffer {
  const header = Buffer.from([0x04, 0x22, 0x4d, 0x18, 0x60, 0x40, 0x82])
  const blockLen = Buffer.alloc(4)
  blockLen.writeUInt32LE((raw.length | 0x80000000) >>> 0, 0)
  const endMark = Buffer.alloc(4)
  return Buffer.concat([header, blockLen, raw, endMark])
}

/** Shuffle sequential bytes into Xet BG4 layout (inverse of `unshuffleBg4`). */
function shuffleBg4(src: Uint8Array): Buffer {
  const groups: number[][] = [[], [], [], []]
  for (let i = 0; i < src.length; i++) groups[i % 4].push(src[i])
  return Buffer.from(groups.flat())
}

const tempDirs: string[] = []
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xet-download-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('xetDownload', () => {
  it('detects Hugging Face resolve URLs and rejects mirrors', () => {
    expect(isHuggingFaceResolveUrl('https://huggingface.co/org/repo/resolve/main/model.gguf')).toBe(true)
    expect(isHuggingFaceResolveUrl('https://hf-mirror.com/org/repo/resolve/main/model.gguf')).toBe(false)
    expect(isHuggingFaceResolveUrl('https://www.modelscope.cn/models/org/repo/resolve/master/model.gguf')).toBe(false)
    expect(isHuggingFaceResolveUrl('https://huggingface.co/org/repo/blob/main/README.md')).toBe(false)
  })

  it('parses xet-auth and xet-reconstruction-info Link headers', () => {
    const link =
      '<https://huggingface.co/api/models/org/repo/xet-read-token/abc>; rel="xet-auth", ' +
      '<https://cas-server.xethub.hf.co/v1/reconstructions/deadbeef>; rel="xet-reconstruction-info"'
    expect(parseXetLinkHeaders(link)).toEqual({
      authUrl: 'https://huggingface.co/api/models/org/repo/xet-read-token/abc',
      reconstructionUrl: 'https://cas-server.xethub.hf.co/v1/reconstructions/deadbeef'
    })
  })

  it('decompresses LZ4 frame with compressed back-reference matches', () => {
    // Literal "ABCD" (4 bytes), then match offset=4, len=8 -> "ABCDABCDABCD" (12 bytes total).
    const compressedBlock = Buffer.from([0x44, 0x41, 0x42, 0x43, 0x44, 0x04, 0x00])
    const frameHeader = Buffer.from([0x04, 0x22, 0x4d, 0x18, 0x60, 0x40, 0x82])
    const blockLen = Buffer.alloc(4)
    blockLen.writeUInt32LE(compressedBlock.length, 0)
    const endMark = Buffer.alloc(4)
    const frame = Buffer.concat([frameHeader, blockLen, compressedBlock, endMark])

    expect(decompressLz4Frame(frame, 12).toString('utf8')).toBe('ABCDABCDABCD')
  })

  it('reverses ByteGrouping4 for both aligned and remainder lengths', () => {
    const aligned = Buffer.from('0123456789abcdef', 'utf8')
    expect(unshuffleBg4(shuffleBg4(aligned)).equals(aligned)).toBe(true)

    const unaligned = Buffer.from('0123456789abcde', 'utf8')
    expect(unshuffleBg4(shuffleBg4(unaligned)).equals(unaligned)).toBe(true)
  })

  it('decodes raw, LZ4, and BG4+LZ4 Xorb chunks in sequence', () => {
    const c0 = Buffer.from('hello-raw-chunk')
    const c1 = Buffer.from('hello-lz4-chunk-data')
    const c2 = Buffer.from('hello-bg4-lz4-chunk-payload!')
    const xorb = Buffer.concat([
      makeXorbChunk(c0, 0),
      makeXorbChunk(makeUncompressedLz4Frame(c1), 1, c1.length),
      makeXorbChunk(makeUncompressedLz4Frame(shuffleBg4(c2)), 2, c2.length)
    ])
    const decoded = decodeXorbChunks(xorb)
    expect(decoded.map((b) => b.toString('utf8'))).toEqual([
      'hello-raw-chunk',
      'hello-lz4-chunk-data',
      'hello-bg4-lz4-chunk-payload!'
    ])
  })

  it('reconstructs, verifies sha256, and lands a multi-chunk file atomically', async () => {
    const dir = makeTempDir()
    const dest = path.join(dir, 'model.gguf')
    const chunkA = Buffer.from('XXXX' + 'alpha-payload-1234567890')
    const chunkB = Buffer.from('beta-payload-abcdefghij')
    const expected = Buffer.concat([chunkA.subarray(4), chunkB])
    const sha256 = crypto.createHash('sha256').update(expected).digest('hex')

    const xorbBytes = Buffer.concat([
      makeXorbChunk(makeUncompressedLz4Frame(chunkA), 1, chunkA.length),
      makeXorbChunk(makeUncompressedLz4Frame(shuffleBg4(chunkB)), 2, chunkB.length)
    ])

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('xet-read-token')) {
        return Response.json({ accessToken: 'tok-123', exp: Math.floor(Date.now() / 1000) + 3600 })
      }
      if (url.includes('/v1/reconstructions/')) {
        return Response.json({
          offset_into_first_range: 4,
          terms: [{ hash: 'xorb1', unpacked_length: chunkA.length + chunkB.length, range: { start: 0, end: 2 } }],
          fetch_info: {
            xorb1: [
              {
                range: { start: 0, end: 2 },
                url: 'https://us.aws.cdn.hf.co/xorbs/default/xorb1?sig=ok',
                url_range: { start: 0, end: xorbBytes.length - 1 }
              }
            ]
          }
        })
      }
      return new Response(new Uint8Array(xorbBytes), { status: 206 })
    }) as unknown as typeof fetch

    const bytes: number[] = []
    const ok = await downloadViaXet('https://huggingface.co/org/repo/resolve/main/model.gguf', dest, {
      sha256,
      sizeBytes: expected.length,
      signal: new AbortController().signal,
      onBytes: (n) => bytes.push(n),
      probe: async () => ({
        hash: 'filehash',
        authUrl: 'https://huggingface.co/api/models/org/repo/xet-read-token/main',
        reconstructionUrl: 'https://cas-server.xethub.hf.co/v1/reconstructions/filehash'
      }),
      fetchImpl
    })

    expect(ok).toBe(true)
    expect(fs.readFileSync(dest).equals(expected)).toBe(true)
    expect(bytes.reduce((a, b) => a + b, 0)).toBe(expected.length)
  })

  it('returns false and leaves dest untouched on sha256 mismatch so HTTP fallback can run', async () => {
    const dir = makeTempDir()
    const dest = path.join(dir, 'model.gguf')
    const chunk = Buffer.from('corrupted-payload')
    const xorbBytes = makeXorbChunk(chunk, 0)

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('xet-read-token')) {
        return Response.json({ accessToken: 'tok-123', exp: Math.floor(Date.now() / 1000) + 3600 })
      }
      if (url.includes('/v1/reconstructions/')) {
        return Response.json({
          offset_into_first_range: 0,
          terms: [{ hash: 'xorb1', unpacked_length: chunk.length, range: { start: 0, end: 1 } }],
          fetch_info: {
            xorb1: [
              {
                range: { start: 0, end: 1 },
                url: 'https://us.aws.cdn.hf.co/xorbs/default/xorb1',
                url_range: { start: 0, end: xorbBytes.length - 1 }
              }
            ]
          }
        })
      }
      return new Response(new Uint8Array(xorbBytes), { status: 206 })
    }) as unknown as typeof fetch

    const ok = await downloadViaXet('https://huggingface.co/org/repo/resolve/main/model.gguf', dest, {
      sha256: '0'.repeat(64),
      sizeBytes: chunk.length,
      signal: new AbortController().signal,
      probe: async () => ({
        hash: 'filehash',
        authUrl: 'https://huggingface.co/api/models/org/repo/xet-read-token/main',
        reconstructionUrl: 'https://cas-server.xethub.hf.co/v1/reconstructions/filehash'
      }),
      fetchImpl
    })

    expect(ok).toBe(false)
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('creates missing parent directories and resumes across cancellation without re-fetching completed chunks', async () => {
    const dir = makeTempDir()
    const dest = path.join(dir, '.weights', 'abc123', 'model.gguf')
    const chunk0 = Buffer.alloc(16, 0x61)
    const chunk1 = Buffer.alloc(16, 0x62)
    const full = Buffer.concat([chunk0, chunk1])
    const sha256 = crypto.createHash('sha256').update(full).digest('hex')
    const xorb0 = makeXorbChunk(chunk0, 0)
    const xorb1 = makeXorbChunk(chunk1, 0)

    const requestedRanges: string[] = []
    const firstAbort = new AbortController()
    const makeFetch = (abortOnSecondWindow: boolean) =>
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('xet-read-token')) {
          return Response.json({ accessToken: 'tok-123', exp: Math.floor(Date.now() / 1000) + 3600 })
        }
        if (url.includes('/v1/reconstructions/')) {
          const range = new Headers(init?.headers).get('range') ?? ''
          requestedRanges.push(range)
          if (range === 'bytes=0-15') {
            return Response.json({
              offset_into_first_range: 0,
              terms: [{ hash: 'xorb0', unpacked_length: 16, range: { start: 0, end: 1 } }],
              fetch_info: {
                xorb0: [
                  {
                    range: { start: 0, end: 1 },
                    url: 'https://us.aws.cdn.hf.co/xorbs/default/xorb0',
                    url_range: { start: 0, end: xorb0.length - 1 }
                  }
                ]
              }
            })
          }
          if (abortOnSecondWindow) {
            firstAbort.abort(new Error('cancelled'))
            throw firstAbort.signal.reason
          }
          return Response.json({
            offset_into_first_range: 0,
            terms: [{ hash: 'xorb1', unpacked_length: 16, range: { start: 0, end: 1 } }],
            fetch_info: {
              xorb1: [
                {
                  range: { start: 0, end: 1 },
                  url: 'https://us.aws.cdn.hf.co/xorbs/default/xorb1',
                  url_range: { start: 0, end: xorb1.length - 1 }
                }
              ]
            }
          })
        }
        return new Response(new Uint8Array(url.endsWith('xorb0') ? xorb0 : xorb1), { status: 206 })
      }) as unknown as typeof fetch

    const probe = async () => ({
      hash: 'filehash',
      authUrl: 'https://huggingface.co/api/models/org/repo/xet-read-token/main',
      reconstructionUrl: 'https://cas-server.xethub.hf.co/v1/reconstructions/filehash'
    })

    await expect(
      downloadViaXet('https://huggingface.co/org/repo/resolve/main/model.gguf', dest, {
        sha256,
        sizeBytes: full.length,
        chunkBytes: 16,
        windowBytes: 16,
        signal: firstAbort.signal,
        probe,
        fetchImpl: makeFetch(true)
      })
    ).rejects.toThrow('cancelled')

    expect(fs.existsSync(`${dest}.part`)).toBe(true)
    expect(fs.existsSync(`${dest}.part.json`)).toBe(true)
    expect(requestedRanges).toEqual(['bytes=0-15', 'bytes=16-31'])

    requestedRanges.length = 0
    const ok = await downloadViaXet('https://huggingface.co/org/repo/resolve/main/model.gguf', dest, {
      sha256,
      sizeBytes: full.length,
      chunkBytes: 16,
      windowBytes: 16,
      signal: new AbortController().signal,
      probe,
      fetchImpl: makeFetch(false)
    })

    expect(ok).toBe(true)
    expect(requestedRanges).toEqual(['bytes=16-31'])
    expect(fs.readFileSync(dest).equals(full)).toBe(true)
    expect(fs.existsSync(`${dest}.part`)).toBe(false)
    expect(fs.existsSync(`${dest}.part.json`)).toBe(false)
  })
})
