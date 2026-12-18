import { lstat, readFile, mkdir } from 'node:fs/promises'

import { Mutex } from 'async-mutex'
import semver from 'semver'
import * as z from 'zod'

import { application } from '@application'
import { atomicWriteFile } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import type { Release } from './contracts'
import {
  catalogUrl,
  isCatalogExpired,
  maxCatalogBytes,
  maxSignatureBytes,
  pinnedReleaseKeys,
  readCatalogCheckpoint,
  type ReleaseKeys,
  type ReleaseRequest,
  type ReleaseUse,
  selectRelease,
  verifyCatalog,
  verifyOfficialRelease
} from './trust'

export type OfficialHost = Omit<ReleaseRequest, 'pluginId' | 'version'>
export interface OfficialPayload {
  bytes: Uint8Array
  signature: Uint8Array
}
export interface DownloadOptions {
  signal?: AbortSignal
  progress?: (received: number, total: number) => void
}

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
  let target = url
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    const response = await request(target, {
      redirect: 'manual',
      credentials: 'omit',
      signal,
      headers: options.etag ? { 'If-None-Match': options.etag } : {}
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      if (response.status === 304 && options.etag) return null
      if (response.status >= 500 && attempt === 0) continue
      if ([301, 302, 303, 307, 308].includes(response.status) && url !== catalogUrl && target === url) {
        const next = new URL(response.headers.get('location') ?? '')
        if (next.origin !== 'https://release-assets.githubusercontent.com' || next.username || next.password)
          throw new Error('Untrusted asset redirect')
        target = next.href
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
  archive: Awaited<ReturnType<typeof verifyOfficialRelease>>
}

/** Main owns the pins, host compatibility and one durable security checkpoint for the profile. */
export class OfficialPluginClient {
  private readonly policy = new Mutex()
  private readonly transfer = new Mutex()
  private readonly stop = new AbortController()
  private refreshing?: Promise<Release[]>
  constructor(
    private readonly host: OfficialHost,
    private readonly keys: ReleaseKeys = pinnedReleaseKeys(),
    private readonly request: typeof fetch = fetch
  ) {}

  close() {
    this.stop.abort()
  }

  refresh() {
    this.refreshing ??= this.refreshOnce().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  private async refreshOnce() {
    const previous = await readCheckpoint()
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(30000)])
    const result = await download(this.request, catalogUrl, maxCatalogBytes, signal, { etag: previous?.etag })
    return this.policy.runExclusive(async () => {
      const raw = result?.raw ?? previous?.raw
      if (!raw) throw new Error('Missing catalog')
      const catalog = await verifyCatalog(raw, this.keys, previous?.raw)
      signal.throwIfAborted()
      if (result) {
        const data = snapshot.parse({ etag: result.etag, signed: raw.toString('utf8') })
        await mkdir(application.getPath('feature.plugins.packages'), { recursive: true })
        await atomicWriteFile(checkpoint(), JSON.stringify(data), { mode: 0o600 })
      }
      return catalog.releases
    })
  }

  async download(pluginId: string, version: string, options: DownloadOptions = {}) {
    const signal = AbortSignal.any([
      this.stop.signal,
      AbortSignal.timeout(90000),
      ...(options.signal ? [options.signal] : [])
    ])
    return this.transfer.runExclusive(async () => {
      signal.throwIfAborted()
      const cached = await readCheckpoint()
      if (!cached) throw new Error('Refresh the official catalog first')
      const request = { ...this.host, pluginId, version }
      const release = selectRelease(await verifyCatalog(cached.raw, this.keys), request)
      if (
        !semver.satisfies(request.sdk, release.engines.sdk) ||
        !semver.satisfies(request.cherry, release.engines.cherry)
      )
        throw new Error('Incompatible release')
      const pkg = await download(this.request, release.assetUrl, release.length, signal, { progress: options.progress })
      const signature = await download(this.request, release.assetUrl + '.jws', maxSignatureBytes, signal)
      if (!pkg || !signature) throw new Error('Missing release assets')
      return this.withVerified(pluginId, version, { bytes: pkg.raw, signature: signature.raw }, (verified) => {
        signal.throwIfAborted()
        return verified
      })
    })
  }

  // Leave a pending update intact until a trial can start. Admission still rechecks the catalog under the lock.
  async canStartTrial() {
    const cached = await readCheckpoint()
    return !!cached && !isCatalogExpired(await readCatalogCheckpoint(cached.raw, this.keys))
  }

  // Keep checkpoint promotion out of the final verification and commit window.
  async withVerified<T>(
    pluginId: string,
    version: string,
    payload: OfficialPayload,
    commit: (verified: VerifiedPackage) => T,
    use: ReleaseUse = 'admission'
  ) {
    return this.policy.runExclusive(async () => {
      const cached = await readCheckpoint()
      if (!cached) throw new Error('Missing catalog')
      const request = { ...this.host, pluginId, version }
      const archive = await verifyOfficialRelease({ ...payload, keys: this.keys, catalog: cached.raw, request }, use)
      this.stop.signal.throwIfAborted()
      return commit({ ...payload, archive, release: archive.release })
    })
  }
}
