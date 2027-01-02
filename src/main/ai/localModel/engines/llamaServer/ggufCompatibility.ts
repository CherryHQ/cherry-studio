import fs from 'node:fs'

import { lt, valid } from 'semver'

const GGUF_MAGIC = 0x46554747 // "GGUF" little-endian
const GGUF_CHUNK_BYTES = 64 * 1024
const MAX_KV_COUNT = 10_000
const MAX_KEY_BYTES = 4096
const MAX_VALUE_BYTES = 256
const MAX_ARRAY_LENGTH = 2_000_000
const MAX_ARRAY_DEPTH = 8
const MAX_CACHE_ENTRIES = 128

const GGUF_TYPE_UINT8 = 0
const GGUF_TYPE_INT8 = 1
const GGUF_TYPE_UINT16 = 2
const GGUF_TYPE_INT16 = 3
const GGUF_TYPE_UINT32 = 4
const GGUF_TYPE_INT32 = 5
const GGUF_TYPE_FLOAT32 = 6
const GGUF_TYPE_BOOL = 7
const GGUF_TYPE_STRING = 8
const GGUF_TYPE_ARRAY = 9
const GGUF_TYPE_UINT64 = 10
const GGUF_TYPE_INT64 = 11
const GGUF_TYPE_FLOAT64 = 12

const SCALAR_BYTE_SIZES: Readonly<Record<number, number>> = {
  [GGUF_TYPE_UINT8]: 1,
  [GGUF_TYPE_INT8]: 1,
  [GGUF_TYPE_UINT16]: 2,
  [GGUF_TYPE_INT16]: 2,
  [GGUF_TYPE_UINT32]: 4,
  [GGUF_TYPE_INT32]: 4,
  [GGUF_TYPE_FLOAT32]: 4,
  [GGUF_TYPE_BOOL]: 1,
  [GGUF_TYPE_UINT64]: 8,
  [GGUF_TYPE_INT64]: 8,
  [GGUF_TYPE_FLOAT64]: 8
}

// `null` means no shipped bundled llama-server version supports this value yet.
const PRE_TOKENIZER_MIN_VERSION: Readonly<Record<string, string | null>> = {
  qwen4: null
}

// Withdrawn Qwen4-35B-A3B first-shard GGUF weights whose headers use `tokenizer.ggml.pre = 'qwen4'`.
const INCOMPATIBLE_WEIGHT_SHA256: Readonly<Record<string, { minVersion: string | null; detail: string }>> = {
  d37d19099ff3c2eebc58c0bea9e0919fb4a1a4697d61e6081660762489b5f433: {
    minVersion: null,
    detail: "pre-tokenizer 'qwen4'"
  },
  '9ac1d6d207656af457571f7acd06896f0af1a71c40cd14ea1c99d2c1d2bd1832': {
    minVersion: null,
    detail: "pre-tokenizer 'qwen4'"
  },
  '790e2aa968be66f52fd0a0c0d34d41f7f4c1695e63bdb6e72212027076a2b155': {
    minVersion: null,
    detail: "pre-tokenizer 'qwen4'"
  },
  '4356054864a5999aabbf931e13198f0c05bc3e9a65f95ab625caa412a2ce25ee': {
    minVersion: null,
    detail: "pre-tokenizer 'qwen4'"
  }
}

export interface GgufCompatibilityMetadata {
  architecture?: string
  preTokenizer?: string
}

export type GgufCompatibilityResult = { compatible: true } | { compatible: false; detail: string }

interface CachedMetadata {
  identity: string
  metadata: GgufCompatibilityMetadata | undefined
}

const metadataCache = new Map<string, CachedMetadata>()

export function clearGgufMetadataCache(): void {
  metadataCache.clear()
}

export function isRuntimeVersionAtLeast(currentVersion: string, minVersion: string): boolean {
  const current = valid(currentVersion)
  const required = valid(minVersion)
  if (!current || !required) return false
  return !lt(current, required)
}

class GgufReader {
  private readonly buffer = Buffer.allocUnsafe(GGUF_CHUNK_BYTES)
  private offset = 0
  private filled = 0
  private filePos = 0

  constructor(
    private readonly fd: number,
    private readonly fileSize: number
  ) {}

  private available(): number {
    return this.filled - this.offset
  }

  private remainingInFile(): number {
    return this.fileSize - (this.filePos - this.filled + this.offset)
  }

  private ensure(count: number): boolean {
    if (count < 0 || count > this.buffer.length) return false
    if (this.available() >= count) return true
    if (this.remainingInFile() < count) return false

    const leftover = this.available()
    if (leftover > 0 && this.offset > 0) {
      this.buffer.copy(this.buffer, 0, this.offset, this.filled)
    }
    this.offset = 0
    this.filled = leftover

    while (this.filled < count) {
      const read = fs.readSync(this.fd, this.buffer, this.filled, this.buffer.length - this.filled, this.filePos)
      if (read <= 0) return false
      this.filled += read
      this.filePos += read
    }
    return true
  }

  readUInt32LE(): number | undefined {
    if (!this.ensure(4)) return undefined
    const value = this.buffer.readUInt32LE(this.offset)
    this.offset += 4
    return value
  }

  readUInt64LE(): number | undefined {
    if (!this.ensure(8)) return undefined
    const value = this.buffer.readBigUInt64LE(this.offset)
    this.offset += 8
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
    return Number(value)
  }

  skip(bytes: number): boolean {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.remainingInFile()) return false
    const buffered = this.available()
    if (bytes <= buffered) {
      this.offset += bytes
      return true
    }
    this.filePos += bytes - buffered
    this.offset = 0
    this.filled = 0
    return true
  }

  readString(maxBytes: number): string | undefined {
    const length = this.readUInt64LE()
    if (length === undefined || length > maxBytes || length > this.remainingInFile()) return undefined
    if (length === 0) return ''
    if (length <= this.buffer.length) {
      if (!this.ensure(length)) return undefined
      const value = this.buffer.toString('utf8', this.offset, this.offset + length)
      this.offset += length
      return value
    }
    return undefined
  }

  skipString(): boolean {
    const length = this.readUInt64LE()
    if (length === undefined) return false
    return this.skip(length)
  }

  skipValue(type: number, depth = 0): boolean {
    const scalarSize = SCALAR_BYTE_SIZES[type]
    if (scalarSize !== undefined) return this.skip(scalarSize)
    if (type === GGUF_TYPE_STRING) return this.skipString()
    if (type === GGUF_TYPE_ARRAY) {
      if (depth >= MAX_ARRAY_DEPTH) return false
      const elemType = this.readUInt32LE()
      const count = this.readUInt64LE()
      if (elemType === undefined || count === undefined || count > MAX_ARRAY_LENGTH) return false
      const elemSize = SCALAR_BYTE_SIZES[elemType]
      if (elemSize !== undefined) return this.skip(count * elemSize)
      if (elemType !== GGUF_TYPE_STRING && elemType !== GGUF_TYPE_ARRAY) return false
      for (let i = 0; i < count; i += 1) {
        if (!this.skipValue(elemType, depth + 1)) return false
      }
      return true
    }
    return false
  }
}

function fileIdentity(stat: fs.Stats): string {
  return `${stat.size}:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}`
}

function setCached(filePath: string, entry: CachedMetadata): void {
  if (metadataCache.has(filePath)) metadataCache.delete(filePath)
  else if (metadataCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = metadataCache.keys().next().value
    if (oldest !== undefined) metadataCache.delete(oldest)
  }
  metadataCache.set(filePath, entry)
}

/**
 * Reads `general.architecture` and `tokenizer.ggml.pre` from a GGUF v2/v3 header without loading tensors.
 * Returns `undefined` for missing, non-GGUF, or corrupt files so callers fail open rather than blocking valid models.
 */
export function readGgufCompatibilityMetadata(
  filePath: string,
  options?: { cache?: boolean }
): GgufCompatibilityMetadata | undefined {
  const useCache = options?.cache ?? true
  const stat = fs.statSync(filePath, { throwIfNoEntry: false })
  if (!stat?.isFile()) return undefined

  const identity = fileIdentity(stat)
  if (useCache) {
    const cached = metadataCache.get(filePath)
    if (cached?.identity === identity) return cached.metadata
  }

  let metadata: GgufCompatibilityMetadata | undefined
  let fd: number | undefined
  try {
    fd = fs.openSync(filePath, 'r')
    const reader = new GgufReader(fd, stat.size)
    const magic = reader.readUInt32LE()
    const version = reader.readUInt32LE()
    if (magic !== GGUF_MAGIC || (version !== 2 && version !== 3)) {
      if (useCache) setCached(filePath, { identity, metadata: undefined })
      return undefined
    }

    const tensorCount = reader.readUInt64LE()
    const kvCount = reader.readUInt64LE()
    if (tensorCount === undefined || kvCount === undefined || kvCount > MAX_KV_COUNT) {
      if (useCache) setCached(filePath, { identity, metadata: undefined })
      return undefined
    }

    const parsed: GgufCompatibilityMetadata = {}
    for (let i = 0; i < kvCount; i += 1) {
      const key = reader.readString(MAX_KEY_BYTES)
      const valueType = reader.readUInt32LE()
      if (key === undefined || valueType === undefined) break

      if (key === 'general.architecture' && valueType === GGUF_TYPE_STRING) {
        const value = reader.readString(MAX_VALUE_BYTES)
        if (value === undefined) break
        parsed.architecture = value
      } else if (key === 'tokenizer.ggml.pre' && valueType === GGUF_TYPE_STRING) {
        const value = reader.readString(MAX_VALUE_BYTES)
        if (value === undefined) break
        parsed.preTokenizer = value
      } else if (!reader.skipValue(valueType)) {
        break
      }

      if (parsed.architecture !== undefined && parsed.preTokenizer !== undefined) break
    }

    metadata = parsed.architecture !== undefined || parsed.preTokenizer !== undefined ? parsed : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close errors after reading metadata.
      }
    }
  }

  if (useCache) setCached(filePath, { identity, metadata })
  return metadata
}

export function checkKnownGgufWeightCompatibility(
  sha256: string | undefined,
  runtimeVersion: string
): GgufCompatibilityResult {
  if (!sha256) return { compatible: true }
  const normalized = sha256.toLowerCase()
  if (!Object.hasOwn(INCOMPATIBLE_WEIGHT_SHA256, normalized)) return { compatible: true }
  const entry = INCOMPATIBLE_WEIGHT_SHA256[normalized]
  if (entry.minVersion === null || !isRuntimeVersionAtLeast(runtimeVersion, entry.minVersion)) {
    return { compatible: false, detail: entry.detail }
  }
  return { compatible: true }
}

export function checkGgufRuntimeCompatibility(
  metadata: GgufCompatibilityMetadata | undefined,
  runtimeVersion: string
): GgufCompatibilityResult {
  if (!metadata) return { compatible: true }

  if (metadata.preTokenizer !== undefined && Object.hasOwn(PRE_TOKENIZER_MIN_VERSION, metadata.preTokenizer)) {
    const minVersion = PRE_TOKENIZER_MIN_VERSION[metadata.preTokenizer]
    if (minVersion === null || !isRuntimeVersionAtLeast(runtimeVersion, minVersion)) {
      return { compatible: false, detail: `pre-tokenizer '${metadata.preTokenizer}'` }
    }
  }

  return { compatible: true }
}

export function checkGgufFileCompatibility(
  filePath: string,
  runtimeVersion: string,
  options?: { cache?: boolean }
): GgufCompatibilityResult {
  return checkGgufRuntimeCompatibility(readGgufCompatibilityMetadata(filePath, options), runtimeVersion)
}
