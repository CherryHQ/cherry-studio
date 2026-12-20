import { createHash } from 'node:crypto'

import { unzipSync, zipSync } from 'fflate'

import { namespace, nativeEntries } from './contracts'
import { parseOfficialManifest, type PluginTarget } from './manifest'

export const maxArchiveBytes = 32 * 1024 * 1024
export const maxArchiveEntries = 4096

const manifestPath = 'plugin.json'
const resource = /^(?:assets\/[\w-]+\.svg|locales\/[\w-]+\.json|apps\/[\w-]+\.html)$/
const devices = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i

function sha256(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

function entryGuard() {
  let total = 0
  const names = new Set<string>()
  return (path: string, size: number) => {
    if (!Number.isSafeInteger(size) || size <= 0 || size > maxArchiveBytes - total || names.size >= maxArchiveEntries) {
      throw new Error('Empty file or package limit exceeded')
    }
    total += size
    const relative = path.slice(namespace.length + 1)
    const allowed =
      path === manifestPath ||
      (path.startsWith(namespace + '/') &&
        (nativeEntries.server === './' + path ||
          nativeEntries.ui === './' + path ||
          relative === 'ui/styles.css' ||
          resource.test(relative)))
    if (!allowed || path.length > 240 || devices.test(path.split('/').at(-1)!)) throw new Error('Invalid package path')
    const folded = path.toLowerCase()
    if (names.has(folded)) throw new Error('Duplicate package path')
    names.add(folded)
  }
}

function describe(files: ReadonlyMap<string, Uint8Array>, target?: PluginTarget) {
  const raw = files.get(manifestPath)
  if (!raw) throw new Error('Missing plugin.json')
  const manifest = parseOfficialManifest(raw, target)
  const { native } = manifest.extension
  const entries = new Set(Object.values(native).map((path) => path.slice(2)))
  for (const path of entries) {
    if (!files.has(path)) throw new Error(`Missing declared entry: ${path}`)
  }
  const inventory = Array.from(files.keys())
    .sort()
    .map((path) => {
      const data = files.get(path)!
      if (path.endsWith('.mjs') && !entries.has(path)) throw new Error(`Undeclared entry: ${path}`)
      if (path.endsWith('.css') && !native.ui) throw new Error('Styles require a UI entry')
      if (data.includes(0)) throw new Error('Binary payload is not supported')
      new TextDecoder('utf-8', { fatal: true }).decode(data)
      return { path, length: data.byteLength, sha256: sha256(data) }
    })
  const fileName = `${manifest.pluginId}-${manifest.version}.cherry`
  if (fileName.length > 255) throw new Error('Package filename too long')
  return { manifest, inventory, fileName }
}

function encode(files: ReadonlyMap<string, Uint8Array>) {
  const sorted = Array.from(files.keys())
    .sort()
    .map((path) => [path, files.get(path)!])
  // ZIP timestamps are local wall time. STORE also bounds the cost of reading untrusted entries.
  const bytes = zipSync(Object.fromEntries(sorted), {
    level: 0,
    mtime: new Date(2000, 0, 1, 12),
    os: 3,
    attrs: 0o100644 << 16
  })
  if (bytes.length > maxArchiveBytes) throw new Error('Package limit exceeded')
  return bytes
}

/** Build the unsigned payload from already bundled files. */
export function packOfficialArchive(files: ReadonlyMap<string, Uint8Array>) {
  const guard = entryGuard()
  for (const [path, data] of files) guard(path, data.byteLength)
  const description = describe(files)
  const bytes = encode(files)
  return { ...description, bytes, sha256: sha256(bytes) }
}

/** Structural verification only. Callers must separately authenticate the expected digest. */
export function inspectOfficialArchive(bytes: Uint8Array, options: { sha256?: string; target?: PluginTarget } = {}) {
  if (bytes.length < 22 || bytes.length > maxArchiveBytes) throw new Error('Invalid archive length')
  const digest = sha256(bytes)
  if (options.sha256 !== undefined && digest !== options.sha256) throw new Error('Archive SHA-256 mismatch')
  const guard = entryGuard()
  const unpacked = unzipSync(bytes, {
    filter({ name, size, originalSize, compression }) {
      if (compression !== 0 || size !== originalSize) throw new Error('Expected stored ZIP entries')
      guard(name, size)
      return true
    }
  })
  const files = new Map(Object.entries(unpacked))
  // Re-encoding rejects hidden entries, alternate modes (including links), header disagreement and CRC changes.
  if (Buffer.compare(encode(files), bytes) !== 0) throw new Error('Non-canonical archive')
  return { ...describe(files, options.target), sha256: digest }
}
