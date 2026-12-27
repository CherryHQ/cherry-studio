import path from 'node:path'

import type { BundleFile } from '@cherrystudio/provider-registry'

import type { ModelBundle } from '../installation/modelBundles'
import { applyDerivation } from './derivations'
import { downloadFile } from './downloadEngine'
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
  /** Pin an explicit user-selected mirror host ahead of automatic speed ranking. */
  preferredHost?: string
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
  let preferredHost: string | undefined = options.preferredHost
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
    const { derivation } = file
    const url = await downloadFile({
      urls: applyGithubMirror(baseUrls, githubMirror),
      githubReleaseUrl: file.key === 'runtime' ? baseUrls[0] : undefined,
      target: `${bundle.id}/${file.key}`,
      destination: path.join(installDir, file.relPath),
      sha256: file.sha256,
      sizeBytes: 'sizeBytes' in file ? file.sizeBytes : undefined,
      signal,
      preferredHost,
      onSource,
      onBytes,
      onVerifying,
      onDiscardPartial,
      onProgress: (fraction) => onProgress?.((doneWeight + file.weight * fraction) / totalWeight),
      transformText: derivation ? (text) => applyDerivation(derivation, text) : undefined
    })
    preferredHost = new URL(url).host
    if (file.urls && 'china' in file.urls) {
      region = url === applyGithubMirror([file.urls.china], githubMirror)[0] ? 'china-first' : 'global-first'
    }
    await options.onFileVerified?.(file)
    doneWeight += file.weight
  }
}
