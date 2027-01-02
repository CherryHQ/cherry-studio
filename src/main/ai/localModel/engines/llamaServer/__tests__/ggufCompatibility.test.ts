import type * as FsModule from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { openSyncMock, realOpenSync } = vi.hoisted(() => ({
  openSyncMock: vi.fn(),
  realOpenSync: { current: null as null | typeof FsModule.openSync }
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule & { default: typeof FsModule }>()
  realOpenSync.current = actual.openSync
  const openSync = (...args: Parameters<typeof actual.openSync>) =>
    openSyncMock(...args) as ReturnType<typeof actual.openSync>
  return {
    ...actual,
    openSync,
    default: { ...actual.default, openSync }
  }
})

import {
  checkGgufFileCompatibility,
  checkGgufRuntimeCompatibility,
  checkKnownGgufWeightCompatibility,
  clearGgufMetadataCache,
  isRuntimeVersionAtLeast,
  readGgufCompatibilityMetadata
} from '../ggufCompatibility'

const GGUF_TYPE_UINT32 = 4
const GGUF_TYPE_STRING = 8
const GGUF_TYPE_ARRAY = 9

function encodeString(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8')
  const len = Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(bytes.length), 0)
  return Buffer.concat([len, bytes])
}

function encodeStringKv(key: string, value: string): Buffer {
  const type = Buffer.alloc(4)
  type.writeUInt32LE(GGUF_TYPE_STRING, 0)
  return Buffer.concat([encodeString(key), type, encodeString(value)])
}

function encodeUint32Kv(key: string, value: number): Buffer {
  const type = Buffer.alloc(4)
  type.writeUInt32LE(GGUF_TYPE_UINT32, 0)
  const payload = Buffer.alloc(4)
  payload.writeUInt32LE(value, 0)
  return Buffer.concat([encodeString(key), type, payload])
}

function encodeStringArrayKv(key: string, values: string[]): Buffer {
  const type = Buffer.alloc(4)
  type.writeUInt32LE(GGUF_TYPE_ARRAY, 0)
  const elemType = Buffer.alloc(4)
  elemType.writeUInt32LE(GGUF_TYPE_STRING, 0)
  const count = Buffer.alloc(8)
  count.writeBigUInt64LE(BigInt(values.length), 0)
  return Buffer.concat([encodeString(key), type, elemType, count, ...values.map(encodeString)])
}

function encodeScalarArrayKv(key: string, values: number[]): Buffer {
  const type = Buffer.alloc(4)
  type.writeUInt32LE(GGUF_TYPE_ARRAY, 0)
  const elemType = Buffer.alloc(4)
  elemType.writeUInt32LE(GGUF_TYPE_UINT32, 0)
  const count = Buffer.alloc(8)
  count.writeBigUInt64LE(BigInt(values.length), 0)
  const payload = Buffer.alloc(values.length * 4)
  values.forEach((value, idx) => payload.writeUInt32LE(value, idx * 4))
  return Buffer.concat([encodeString(key), type, elemType, count, payload])
}

function buildSyntheticGguf(kvs: Buffer[], version = 3): Buffer {
  const header = Buffer.alloc(24)
  header.write('GGUF', 0, 'ascii')
  header.writeUInt32LE(version, 4)
  header.writeBigUInt64LE(0n, 8) // tensor count
  header.writeBigUInt64LE(BigInt(kvs.length), 16)
  return Buffer.concat([header, ...kvs])
}

const tempDirs: string[] = []

function writeTempGguf(filename: string, contents: Buffer): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'gguf-compat-test-'))
  tempDirs.push(dir)
  const fullPath = path.join(dir, filename)
  writeFileSync(fullPath, contents)
  return fullPath
}

beforeEach(() => {
  openSyncMock.mockImplementation((...args: Parameters<typeof FsModule.openSync>) => realOpenSync.current!(...args))
})

afterEach(() => {
  openSyncMock.mockReset()
  clearGgufMetadataCache()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ggufCompatibility', () => {
  it('flags qwen4 pre-tokenizer and qwen4exp architecture as incompatible on llama-server 0.0.12892', () => {
    const file = writeTempGguf(
      'qwen4.gguf',
      buildSyntheticGguf([
        encodeStringKv('general.architecture', 'qwen4exp'),
        encodeUint32Kv('general.file_type', 2),
        encodeStringArrayKv('tokenizer.ggml.tokens', ['<pad>', '<s>', '</s>', 'hello', 'world', 'foo', 'bar']),
        encodeScalarArrayKv('tokenizer.ggml.token_type', [1, 2, 3, 1, 1, 1, 1]),
        encodeStringKv('tokenizer.ggml.model', 'gpt2'),
        encodeStringKv('tokenizer.ggml.pre', 'qwen4')
      ])
    )

    expect(readGgufCompatibilityMetadata(file)).toEqual({
      architecture: 'qwen4exp',
      preTokenizer: 'qwen4'
    })
    expect(checkGgufFileCompatibility(file, '0.0.12892')).toEqual({
      compatible: false,
      detail: "pre-tokenizer 'qwen4'"
    })
  })

  it('allows supported qwen35 models after skipping tokenizer arrays', () => {
    const file = writeTempGguf(
      'qwen35.gguf',
      buildSyntheticGguf([
        encodeStringKv('general.architecture', 'qwen35'),
        encodeStringArrayKv('tokenizer.ggml.tokens', ['a', 'b', 'c', 'd']),
        encodeStringKv('tokenizer.ggml.model', 'gpt2'),
        encodeStringKv('tokenizer.ggml.pre', 'qwen35')
      ])
    )

    expect(readGgufCompatibilityMetadata(file)).toEqual({
      architecture: 'qwen35',
      preTokenizer: 'qwen35'
    })
    expect(checkGgufFileCompatibility(file, '0.0.12892')).toEqual({ compatible: true })
  })

  it('allows qwen3.8-flash-next (qwen4exp architecture with qwen35 pre-tokenizer) on llama-server 0.0.12892', () => {
    const file = writeTempGguf(
      'qwen38-flash-next.gguf',
      buildSyntheticGguf([
        encodeStringKv('general.architecture', 'qwen4exp'),
        encodeStringKv('tokenizer.ggml.pre', 'qwen35')
      ])
    )

    expect(readGgufCompatibilityMetadata(file)).toEqual({
      architecture: 'qwen4exp',
      preTokenizer: 'qwen35'
    })
    expect(checkGgufFileCompatibility(file, '0.0.12892')).toEqual({ compatible: true })
  })

  it('blocks known incompatible Qwen4 weight sha256 values and allows other hashes', () => {
    const withdrawnHashes = [
      'd37d19099ff3c2eebc58c0bea9e0919fb4a1a4697d61e6081660762489b5f433',
      '9ac1d6d207656af457571f7acd06896f0af1a71c40cd14ea1c99d2c1d2bd1832',
      '790e2aa968be66f52fd0a0c0d34d41f7f4c1695e63bdb6e72212027076a2b155',
      '4356054864a5999aabbf931e13198f0c05bc3e9a65f95ab625caa412a2ce25ee'
    ]
    for (const hash of withdrawnHashes) {
      expect(checkKnownGgufWeightCompatibility(hash, '0.0.12892')).toEqual({
        compatible: false,
        detail: "pre-tokenizer 'qwen4'"
      })
      expect(checkKnownGgufWeightCompatibility(hash.toUpperCase(), '0.0.12892')).toEqual({
        compatible: false,
        detail: "pre-tokenizer 'qwen4'"
      })
    }
    expect(checkKnownGgufWeightCompatibility('a'.repeat(64), '0.0.12892')).toEqual({ compatible: true })
    expect(checkKnownGgufWeightCompatibility(undefined, '0.0.12892')).toEqual({ compatible: true })
  })

  it('skips metadata cache when cache option is false', () => {
    const file = writeTempGguf(
      'part-qwen4.gguf.part',
      buildSyntheticGguf([
        encodeStringKv('general.architecture', 'qwen4exp'),
        encodeStringKv('tokenizer.ggml.pre', 'qwen4')
      ])
    )

    expect(checkGgufFileCompatibility(file, '0.0.12892', { cache: false })).toEqual({
      compatible: false,
      detail: "pre-tokenizer 'qwen4'"
    })
    expect(checkGgufFileCompatibility(file, '0.0.12892', { cache: false })).toEqual({
      compatible: false,
      detail: "pre-tokenizer 'qwen4'"
    })
    expect(openSyncMock).toHaveBeenCalledTimes(2)
  })

  it('skips large string arrays beyond the 64 KiB read buffer chunk', () => {
    const longTokens = Array.from({ length: 100 }, (_, i) => `tok_${i}_${'x'.repeat(1024)}`)
    const file = writeTempGguf(
      'large-vocab.gguf',
      buildSyntheticGguf([
        encodeStringKv('general.architecture', 'qwen4exp'),
        encodeStringArrayKv('tokenizer.ggml.tokens', longTokens),
        encodeStringKv('tokenizer.ggml.pre', 'qwen4')
      ])
    )

    expect(readGgufCompatibilityMetadata(file)).toEqual({
      architecture: 'qwen4exp',
      preTokenizer: 'qwen4'
    })
  })

  it('fails open for non-GGUF, truncated, corrupt, and missing files', () => {
    const notGguf = writeTempGguf('plain.gguf', Buffer.from('not a gguf file'))
    const truncated = writeTempGguf(
      'truncated.gguf',
      buildSyntheticGguf([encodeStringKv('general.architecture', 'qwen4exp')]).subarray(0, 28)
    )
    const missing = path.join(path.dirname(notGguf), 'does-not-exist.gguf')

    expect(readGgufCompatibilityMetadata(notGguf)).toBeUndefined()
    expect(readGgufCompatibilityMetadata(truncated)).toBeUndefined()
    expect(readGgufCompatibilityMetadata(missing)).toBeUndefined()
    expect(checkGgufFileCompatibility(notGguf, '0.0.12892')).toEqual({ compatible: true })
    expect(checkGgufFileCompatibility(truncated, '0.0.12892')).toEqual({ compatible: true })
    expect(checkGgufFileCompatibility(missing, '0.0.12892')).toEqual({ compatible: true })
    expect(checkGgufRuntimeCompatibility(undefined, '0.0.12892')).toEqual({ compatible: true })
  })

  it('fails open on transient I/O errors without caching them', () => {
    const file = writeTempGguf(
      'transient-qwen4.gguf',
      buildSyntheticGguf([
        encodeStringKv('general.architecture', 'qwen4exp'),
        encodeStringKv('tokenizer.ggml.pre', 'qwen4')
      ])
    )
    openSyncMock.mockImplementationOnce(() => {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    })

    expect(checkGgufFileCompatibility(file, '0.0.12892')).toEqual({ compatible: true })
    expect(checkGgufFileCompatibility(file, '0.0.12892')).toEqual({
      compatible: false,
      detail: "pre-tokenizer 'qwen4'"
    })
    expect(openSyncMock).toHaveBeenCalledTimes(2)
  })

  it('compares runtime versions using semver', () => {
    expect(isRuntimeVersionAtLeast('0.0.12892', '0.0.12892')).toBe(true)
    expect(isRuntimeVersionAtLeast('0.0.13000', '0.0.12892')).toBe(true)
    expect(isRuntimeVersionAtLeast('0.0.12892', '0.0.13000')).toBe(false)
    expect(isRuntimeVersionAtLeast('invalid', '0.0.12892')).toBe(false)
    expect(isRuntimeVersionAtLeast('0.0.12892', 'invalid')).toBe(false)
  })
})
