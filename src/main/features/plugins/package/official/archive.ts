import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

import { parse as parseScript, tokTypes } from 'acorn'
import { list } from 'tar'
import * as z from 'zod'

import { workerSlots } from '../../../../../shared/utils/pluginWorkerSlots'
import { maxWorkerBytes, namespace, nativeEntries, officialPagePath, workerEntries } from './contracts'
import { parseCommunityManifest, parseOfficialManifest, type PluginTarget, readOfficialJson } from './manifest'

export const maxArchiveBytes = 32 * 1024 * 1024
export const maxArchiveEntries = 4096

const manifestPath = 'plugin.json'
const modulePaths = new Set(
  [...Object.values(nativeEntries), ...Object.values(workerEntries)].map((entry) => entry.slice(2))
)
const resource = /^(?:assets\/[\w-]+\.svg|locales\/[\w-]+\.json)$/
const devices = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i

export function entryGuard(channel: PackageChannel) {
  let total = 0
  const names = new Set<string>()
  return (path: string, size: number) => {
    if (!Number.isSafeInteger(size) || size <= 0 || size > maxArchiveBytes - total || names.size >= maxArchiveEntries) {
      throw new Error('Empty file or package limit exceeded')
    }
    total += size
    const relative = path.slice(namespace.length + 1)
    const page = channel === 'community' ? /^apps\/[\w-]+\.html$/.test(relative) : path === officialPagePath
    const allowed =
      path === manifestPath ||
      modulePaths.has(path) ||
      (path.startsWith(namespace + '/') && (page || relative === 'ui/styles.css' || resource.test(relative)))
    if (!allowed || path.length > 240 || devices.test(path.split('/').at(-1)!)) throw new Error('Invalid package path')
    const folded = path.toLowerCase()
    if (names.has(folded)) throw new Error('Duplicate package path')
    names.add(folded)
  }
}

export type PackageChannel = 'official' | 'community'

type Manifest = ReturnType<typeof parseOfficialManifest | typeof parseCommunityManifest>
type ManifestParser<M> = (bytes: Uint8Array, target?: PluginTarget) => M

export function validateFiles<M extends Manifest>(
  files: ReadonlyMap<string, Uint8Array>,
  parse: ManifestParser<M>,
  target?: PluginTarget
) {
  const raw = files.get(manifestPath)
  if (!raw) throw new Error('Missing plugin.json')
  const manifest = parse(raw, target)
  const { native } = manifest.extension
  const workers = 'workers' in manifest.extension ? manifest.extension.workers : undefined
  const entries = new Set(Object.values(native).flatMap((path) => (path ? [path.slice(2)] : [])))
  for (const slot of workerSlots) {
    const worker = workers?.[slot]
    if (!worker) continue
    const path = worker.entry.slice(2)
    const bytes = files.get(path)
    if (!bytes || !bytes.length || bytes.length > maxWorkerBytes)
      throw new Error('Missing or oversized Worker: ' + path)
    // A packaging invariant for reviewed code. Browser APIs still require explicit host trust.
    parseScript(new TextDecoder('utf-8', { fatal: true }).decode(bytes), {
      sourceType: 'module',
      ecmaVersion: 'latest',
      onToken(token) {
        const { type } = token
        if (
          type === tokTypes._import ||
          type === tokTypes._export ||
          (type === tokTypes.name &&
            'value' in token &&
            (token.value === 'importScripts' || token.value === 'Worker' || token.value === 'SharedWorker'))
        )
          throw new Error('Expected a self-contained Worker')
      }
    })
    entries.add(path)
  }
  for (const path of entries) {
    if (!files.has(path)) throw new Error(`Missing declared entry: ${path}`)
  }
  for (const [path, data] of files) {
    if (path.endsWith('.mjs') && !entries.has(path)) throw new Error(`Undeclared entry: ${path}`)
    if (path.endsWith('.css') && !('ui' in native && native.ui)) throw new Error('Unexpected renderer stylesheet')
    if (data.includes(0)) throw new Error('Binary payload is not supported')
    new TextDecoder('utf-8', { fatal: true }).decode(data)
  }
  return manifest
}

export const maxTarballBytes = maxArchiveBytes + 128 * 1024
// Account for tar headers, block padding and long paths without relaxing the plugin byte limit.
const maxExpandedBytes = maxArchiveBytes + (maxArchiveEntries + 4) * 2048
const identity = z.object({ name: z.string(), version: z.string() })

export function npmPackage({ pluginId }: { pluginId: string }) {
  return `@cherrystudio/official-${pluginId.slice('cherry.'.length)}`
}

export function communityPackage(pluginId: string) {
  const dot = pluginId.indexOf('.')
  return `@${pluginId.slice(0, dot)}/cherry-plugin-${pluginId.slice(dot + 1)}`
}

interface ArchiveOptions {
  integrity?: string
  target?: PluginTarget
}

export function readCommunityArchive(bytes: Uint8Array, options: ArchiveOptions = {}) {
  return readArchive(bytes, options, 'community', parseCommunityManifest, ({ pluginId }) => communityPackage(pluginId))
}

/** Authenticate supplied integrity before decoding. Local tooling can also inspect unsigned builds. */
export function readOfficialArchive(bytes: Uint8Array, options: ArchiveOptions = {}) {
  return readArchive(bytes, options, 'official', parseOfficialManifest, npmPackage)
}

function readArchive<M extends Manifest>(
  bytes: Uint8Array,
  options: ArchiveOptions,
  channel: PackageChannel,
  parse: ManifestParser<M>,
  packageName: (manifest: M) => string
) {
  if (!bytes.length || bytes.length > maxTarballBytes) throw new Error('Invalid archive length')
  const hash = createHash('sha512').update(bytes).digest()
  const integrity = 'sha512-' + hash.toString('base64')
  if (options.integrity !== undefined && options.integrity !== integrity) throw new Error('npm integrity mismatch')
  const tar = gunzipSync(bytes, { maxOutputLength: maxExpandedBytes })
  // tar auto-detects gzip even with gzip disabled. Only the outer stream may be compressed.
  if (tar[0] === 0x1f && tar[1] === 0x8b) throw new Error('Invalid npm archive')
  const guard = entryGuard(channel)
  const files = new Map<string, Buffer>()
  const reader = list({
    brotli: false,
    zstd: false,
    strict: true,
    sync: true,
    onReadEntry(entry) {
      if (entry.type !== 'File' || !entry.path.startsWith('package/')) throw new Error('Unexpected npm entry')
      const path = entry.path.slice('package/'.length)
      if (path === 'package.json') {
        if (files.has(path) || !entry.size || entry.size > 4096) throw new Error('Unexpected npm metadata')
      } else {
        guard(path, entry.size)
      }
      const chunks: Buffer[] = []
      entry.on('data', (chunk: Buffer) => chunks.push(chunk))
      entry.on('end', () => {
        const data = Buffer.concat(chunks)
        if (data.length !== entry.size) throw new Error('Incomplete npm entry')
        files.set(path, data)
      })
    }
  })
  reader.on('ignoredEntry', () => {
    throw new Error('Unexpected npm entry')
  })
  reader.end(tar)
  const raw = files.get('package.json')
  if (!raw) throw new Error('Missing npm metadata')
  files.delete('package.json')
  const manifest = validateFiles(files, parse, options.target)
  const metadata = readOfficialJson(raw, 4096)
  const result = identity.safeParse(metadata)
  if (!result.success || result.data.name !== packageName(manifest) || result.data.version !== manifest.version)
    throw new Error('Unexpected npm package identity')
  return { manifest, integrity, digest: hash.toString('hex'), metadata, files: Object.fromEntries(files) }
}
