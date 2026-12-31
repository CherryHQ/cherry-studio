import type { KeyObject } from 'node:crypto'
import { lstat, readFile, mkdir } from 'node:fs/promises'

import { Mutex, Semaphore } from 'async-mutex'
import semver from 'semver'
import * as z from 'zod'

import { application } from '@application'
import { npmPackage } from '@cherrystudio/agent-plugin-format/archive'
import {
  listingFiles,
  maxReadmeBytes,
  officialDirectory,
  readIntroduction
} from '@cherrystudio/agent-plugin-format/listing'
import { readOfficialJson } from '@cherrystudio/agent-plugin-format/manifest'
import { atomicWriteFile } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { previewPluginManifest } from '../parser'
import { officialHostAccess } from './access'
import type { Release, ExecutionApprovals } from './contracts'
import {
  approvalsUrl,
  catalogUrl,
  isCatalogExpired,
  readCatalogCheckpoint,
  maxCatalogBytes,
  type ReleaseRequest,
  type ReleaseUse,
  releaseAvailable,
  selectRelease,
  verifyApprovals,
  verifyCatalog,
  verifyOfficialRelease
} from './trust'

export type OfficialHost = Omit<ReleaseRequest, 'pluginId' | 'version'>
function compatible(host: OfficialHost, release: Release) {
  return semver.satisfies(host.sdk, release.engines.sdk) && semver.satisfies(host.cherry, release.engines.cherry)
}

export interface OfficialPayload {
  bytes: Uint8Array
}
export interface DownloadOptions {
  signal?: AbortSignal
  progress?: (received: number, total: number) => void
}

const maxMetadataBytes = 1024 * 1024
const maxManifestBytes = 256 * 1024
const listingMetadata = z.object({
  name: z.string(),
  version: z.string(),
  dist: z.object({ integrity: z.string() }),
  cherrySource: z.string(),
  repository: z.object({ directory: z.string().regex(officialDirectory) })
})

const snapshot = z.strictObject({ etag: z.string().max(512).nullable(), signed: z.string() })
const checkpoint = () =>
  AbsoluteFilePathSchema.parse(application.getPath('feature.plugins.packages', '.official-catalog.json'))

async function readCheckpoint() {
  const file = checkpoint()
  try {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > maxCatalogBytes * 2) throw new Error('Invalid catalog checkpoint')
    const { signed, etag } = snapshot.parse(JSON.parse(await readFile(file, 'utf8')))
    return { raw: Buffer.from(signed), etag }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function download(
  request: typeof fetch,
  url: string,
  limit: number,
  signal: AbortSignal,
  options: { etag?: string | null; progress?: DownloadOptions['progress'] } = {}
) {
  let retried = false
  for (;;) {
    signal.throwIfAborted()
    const response = await request(url, {
      redirect: 'manual',
      credentials: 'omit',
      signal,
      headers: options.etag ? { 'If-None-Match': options.etag } : {}
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      if (response.status === 304 && options.etag) return null
      if (response.status >= 500 && !retried) {
        retried = true
        continue
      }
      throw new Error(`Plugin download failed (HTTP ${response.status})`)
    }
    const reader = response.body?.getReader()
    if (!reader) throw new Error('Empty plugin response')
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      if (Number(response.headers.get('content-length')) > limit) throw new Error('Plugin download exceeds limit')
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > limit) throw new Error('Plugin download exceeds limit')
        chunks.push(value)
        options.progress?.(size, limit)
        signal.throwIfAborted()
      }
      return { raw: Buffer.concat(chunks, size), etag: response.headers.get('etag') }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
}

export interface VerifiedPackage extends OfficialPayload {
  release: Release
  approval?: ExecutionApprovals['entries'][number]
  archive: Awaited<ReturnType<typeof verifyOfficialRelease>>
}

/** Main owns the pins, host compatibility and one durable security checkpoint for the profile. */
export class OfficialPluginClient {
  private readonly policy = new Mutex()
  private readonly transfer = new Mutex()
  private readonly listingSlots = new Semaphore(4)
  private session: {
    stop: AbortController
    refreshing?: Promise<Release[]>
    approvals?: ExecutionApprovals & { expiresAt: number }
  } = {
    stop: new AbortController()
  }
  constructor(
    private readonly key: KeyObject,
    private readonly host: OfficialHost,
    private readonly request: typeof fetch = fetch
  ) {}

  get signal() {
    return this.session.stop.signal
  }

  approvesLive(id: string, version: string | null, digest: string) {
    const { approvals } = this.session
    if (!approvals || approvals.expiresAt <= Date.now() / 1000 || this.signal.aborted) return false
    const integrity = 'sha512-' + Buffer.from(digest, 'hex').toString('base64')
    return approvals.entries.some(
      (a) => a.pluginId === id && a.version === version && a.integrity === integrity && a.live
    )
  }

  close() {
    this.session.stop.abort()
  }

  reopen() {
    if (this.signal.aborted) this.session = { stop: new AbortController() }
  }

  async needsCatalogRefresh() {
    const cached = await readCheckpoint()
    return !cached || isCatalogExpired(await readCatalogCheckpoint(cached.raw, this.key))
  }

  refresh() {
    const session = this.session
    session.refreshing ??= this.refreshOnce().finally(() => {
      session.refreshing = undefined
    })
    return session.refreshing
  }

  private async refreshOnce() {
    const lifetime = this.signal
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30000)])
    // A previous session may still be finishing an atomic checkpoint write.
    const previous = await this.policy.runExclusive(readCheckpoint)
    const result = await download(this.request, catalogUrl, maxCatalogBytes, signal, { etag: previous?.etag })
    const raw = result?.raw ?? previous?.raw
    if (!raw) throw new Error('Missing catalog')
    const catalog = await verifyCatalog(raw, this.key, result ? previous?.raw : undefined)
    signal.throwIfAborted()
    // A missing or lagging sidecar must never hold back a revocation or authorize execution.
    const approvals = await download(
      this.request,
      approvalsUrl,
      maxCatalogBytes,
      AbortSignal.any([signal, AbortSignal.timeout(3000)])
    )
      .then((file) => file && verifyApprovals(file.raw, this.key, catalog))
      .catch(() => undefined)
    return this.policy.runExclusive(async () => {
      lifetime.throwIfAborted()
      if (isCatalogExpired(catalog)) throw new Error('Expired catalog')
      if (result) {
        const data = snapshot.parse({ etag: result.etag, signed: raw.toString('utf8') })
        await mkdir(application.getPath('feature.plugins.packages'), { recursive: true })
        await atomicWriteFile(checkpoint(), JSON.stringify(data), { mode: 0o600 })
      }
      lifetime.throwIfAborted()
      this.session.approvals = approvals ? { ...approvals, expiresAt: catalog.expiresAt } : undefined
      return catalog.releases.filter(
        (release) => releaseAvailable(catalog, release, this.host) && compatible(this.host, release)
      )
    })
  }

  /** Registry metadata can identify a directory for display only. The host fixes all origins and filenames. */
  async listing(release: Release, language: keyof typeof listingFiles, signal: AbortSignal) {
    return this.listingSlots
      .runExclusive(async () => {
        const name = npmPackage(release)
        const url = 'https://registry.npmjs.org/' + name.replace('/', '%2f') + '/' + release.version
        const response = await download(this.request, url, maxMetadataBytes, signal)
        if (!response) return
        const metadata = listingMetadata.parse(readOfficialJson(response.raw, maxMetadataBytes))
        if (
          metadata.name !== name ||
          metadata.version !== release.version ||
          metadata.dist.integrity !== release.integrity ||
          metadata.cherrySource !== release.sourceSha
        )
          return
        const { readme, changelog } = listingFiles[language]
        const path = release.sourceSha + '/' + metadata.repository.directory + '/'
        const raw = 'https://raw.githubusercontent.com/CherryHQ/cherry-studio/' + path
        const base = 'https://github.com/CherryHQ/cherry-studio/blob/' + path
        const [introduction, icon, manifest] = await Promise.all([
          download(this.request, raw + readme, maxReadmeBytes, signal)
            .then((file) => file && readIntroduction(file.raw))
            .catch(() => undefined),
          download(this.request, raw + 'src/assets/icon.svg', 32 * 1024, signal).catch(() => undefined),
          download(this.request, raw + 'plugin.json', maxManifestBytes, signal)
            .then((file) => file && previewPluginManifest(readOfficialJson(file.raw, maxManifestBytes)))
            .catch(() => undefined)
        ])
        return {
          ...(manifest?.name === release.pluginId &&
            manifest.version === release.version && {
              manifest: { ...manifest, hostAccess: manifest.hostAccess && officialHostAccess(manifest.hostAccess) }
            }),
          ...(introduction && {
            introduction: { ...introduction, readme: base + readme, changelog: base + changelog }
          }),
          ...(icon?.raw.length && { logoDataUrl: 'data:image/svg+xml;base64,' + icon.raw.toString('base64') })
        }
      })
      .catch(() => undefined)
  }

  async download(pluginId: string, version: string, options: DownloadOptions = {}) {
    const signal = AbortSignal.any([
      this.signal,
      AbortSignal.timeout(90000),
      ...(options.signal ? [options.signal] : [])
    ])
    signal.throwIfAborted()
    // The mutex cannot cancel one waiter. Reject promptly and skip its work when the lock becomes available.
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const transfer = this.transfer.runExclusive(async () => {
      signal.throwIfAborted()
      const cached = await readCheckpoint()
      if (!cached) throw new Error('Refresh the official catalog first')
      const request = { ...this.host, pluginId, version }
      const release = selectRelease(await verifyCatalog(cached.raw, this.key), request)
      if (!compatible(request, release)) throw new Error('Incompatible release')
      const pkg = await download(this.request, release.assetUrl, release.tarballLength, signal, {
        progress: options.progress
      })
      if (!pkg) throw new Error('Missing npm package')
      return this.withVerified(pluginId, version, { bytes: pkg.raw }, (verified) => {
        signal.throwIfAborted()
        return verified
      })
    })
    return Promise.race([transfer, cancelled.promise]).finally(() => signal.removeEventListener('abort', abort))
  }

  // Keep checkpoint promotion out of the final verification and commit window.
  async withVerified<T>(
    pluginId: string,
    version: string,
    payload: OfficialPayload,
    commit: (verified: VerifiedPackage) => T,
    use: ReleaseUse = 'admission'
  ) {
    const signal = this.signal
    return this.policy.runExclusive(async () => {
      const cached = await readCheckpoint()
      if (!cached) throw new Error('Missing catalog')
      const request = { ...this.host, pluginId, version }
      const archive = await verifyOfficialRelease({ ...payload, key: this.key, catalog: cached.raw, request }, use)
      signal.throwIfAborted()
      const { approvals } = this.session
      const approval =
        approvals?.sequence === archive.sequence && archive.expiresAt > Date.now() / 1000
          ? approvals.entries.find(
              (a) => a.pluginId === pluginId && a.version === version && a.integrity === archive.integrity
            )
          : undefined
      return commit({ ...payload, archive, release: archive.release, approval })
    })
  }
}
