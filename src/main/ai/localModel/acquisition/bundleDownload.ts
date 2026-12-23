import path from 'node:path'

import type { BundleFile } from '@cherrystudio/provider-registry'

import type { ModelBundle } from '../installation/modelBundles'
import { applyDerivation } from './derivations'
import {
  fetchTextVerified,
  MIRROR_PROBE_MIN_BYTES,
  rankMirrorsBySpeed,
  streamToFileVerified,
  withMirrorFallback,
  writeFileAtomic
} from './downloadEngine'
import {
  applyGithubMirror,
  type DownloadSourcePreference,
  type ModelSourceId,
  orderDownloadUrls,
  readInstallMirrorSettings,
  resolveModelFileUrl
} from './modelSource'

/**
 * Fetching a bundle: mirror throughput race for large files, one weighted progress bar
 * across the files that are actually missing, and each file verified before it lands.
 */

export interface BundleDownloadOptions {
  sourceOrder: readonly [ModelSourceId, ...ModelSourceId[]]
  signal: AbortSignal
  /** Absolute directory the files are written under. */
  installDir: string
  /** 0–1 across `files`, weighted by {@link BundleFile.weight}. */
  onProgress?: (fraction: number) => void
  /** Host of each mirror as a file starts fetching from it, including fallbacks. */
  onSource?: (host: string) => void
  /** Byte delta transferred from the network for speed/ETA tracking. */
  onBytes?: (deltaBytes: number, reusableDeltaBytes?: number) => void
  /** Called right before hashing a completed large download file. */
  onVerifying?: () => void
  /** Re-validates disk space when a fallback discards a partial file. */
  onDiscardPartial?: () => Promise<void>
  onFileVerified?: (file: BundleFile) => Promise<void>
}

function prioritizeHost(urls: readonly string[], host: string): string[] {
  const preferred = urls.filter((u) => new URL(u).host === host)
  return preferred.length > 0 ? [...preferred, ...urls.filter((u) => new URL(u).host !== host)] : [...urls]
}

/**
 * Download `files` (a subset of `bundle`'s, normally the ones missing from disk) into
 * `installDir`.
 *
 * Keep the last verified host/region first within this run.
 */
export async function downloadBundleFiles(
  bundle: ModelBundle,
  files: readonly BundleFile[],
  options: BundleDownloadOptions
): Promise<void> {
  const { sourceOrder, signal, installDir, onProgress, onSource, onBytes, onVerifying, onDiscardPartial } = options
  const { githubMirror } = readInstallMirrorSettings()
  const totalWeight = files.reduce((sum, file) => sum + file.weight, 0)
  let doneWeight = 0
  let preferredHost: string | undefined
  let region: DownloadSourcePreference = sourceOrder[0] === 'modelscope' ? 'china-first' : 'global-first'

  for (const file of files) {
    const baseUrls = file.urls
      ? orderDownloadUrls(file.urls, region)
      : file.sources
        ? sourceOrder.flatMap((id) =>
            file.sources
              .filter((source) => source.source === id)
              .map((source) => resolveModelFileUrl(id, source.repo, source.remoteFile, source.revision))
          )
        : sourceOrder.map((id) => resolveModelFileUrl(id, file.repo, file.remoteFile))
    const rawUrls = applyGithubMirror(baseUrls, githubMirror)

    const fileSizeBytes = 'sizeBytes' in file ? file.sizeBytes : undefined
    let urls = preferredHost ? prioritizeHost(rawUrls, preferredHost) : rawUrls
    if (!preferredHost && rawUrls.length > 1 && (fileSizeBytes ?? 0) >= MIRROR_PROBE_MIN_BYTES) {
      urls = await rankMirrorsBySpeed(rawUrls, signal)
    }

    await withMirrorFallback(urls, signal, `${bundle.id}/${file.key}`, async (url) => {
      const host = new URL(url).host
      onSource?.(host)
      await writeBundleFile(
        file,
        url,
        path.join(installDir, file.relPath),
        signal,
        (fraction) => onProgress?.((doneWeight + file.weight * fraction) / totalWeight),
        onBytes,
        onVerifying,
        onDiscardPartial
      )
      preferredHost = host
      if (file.urls && 'china' in file.urls) {
        region = url === applyGithubMirror([file.urls.china], githubMirror)[0] ? 'china-first' : 'global-first'
      }
    })
    await options.onFileVerified?.(file)
    doneWeight += file.weight
    onProgress?.(doneWeight / totalWeight)
  }
}

async function writeBundleFile(
  file: BundleFile,
  url: string,
  dest: string,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
  onBytes?: (deltaBytes: number, reusableDeltaBytes?: number) => void,
  onVerifying?: () => void,
  onDiscardPartial?: () => Promise<void>
): Promise<void> {
  const { derivation, sha256 } = file
  const sizeBytes = 'sizeBytes' in file ? file.sizeBytes : undefined
  if (!derivation) {
    await streamToFileVerified(url, dest, {
      sha256,
      signal,
      sizeBytes,
      onProgress,
      onBytes,
      onVerifying,
      onDiscardPartial
    })
    return
  }
  // Derived files are small configs whose bytes are rewritten before they land, so
  // streaming them to disk would only write something that is not the artifact.
  const fetched = await fetchTextVerified(url, { sha256, signal })
  signal.throwIfAborted()
  await writeFileAtomic(dest, applyDerivation(derivation, fetched))
  signal.throwIfAborted()
  onProgress(1)
}
