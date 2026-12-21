import path from 'node:path'

import type { BundleFile, ModelBundle } from '../catalog/types'
import { applyDerivation } from './derivations'
import { fetchTextVerified, streamToFileVerified, withMirrorFallback, writeFileAtomic } from './downloadEngine'
import {
  type DownloadSourcePreference,
  type ModelSourceId,
  orderDownloadUrls,
  resolveModelFileUrl
} from './modelSource'

/**
 * Fetching a bundle: one mirror decision for the whole run, one weighted progress bar
 * across the files that are actually missing, and each file verified before it lands.
 */

export interface BundleDownloadOptions {
  sourceOrder: readonly [ModelSourceId, ...ModelSourceId[]]
  signal: AbortSignal
  /** Absolute directory the files are written under. */
  installDir: string
  /** 0–1 across `files`, weighted by {@link BundleFile.weight}. */
  onProgress?: (fraction: number) => void
}

/**
 * Download `files` (a subset of `bundle`'s, normally the ones missing from disk) into
 * `installDir`.
 *
 * Keep the last verified region first for regional URL pairs within this run.
 */
export async function downloadBundleFiles(
  bundle: ModelBundle,
  files: readonly BundleFile[],
  options: BundleDownloadOptions
): Promise<void> {
  const { sourceOrder, signal, installDir, onProgress } = options
  const totalWeight = files.reduce((sum, file) => sum + file.weight, 0)
  let doneWeight = 0
  let region: DownloadSourcePreference = sourceOrder[0] === 'modelscope' ? 'china-first' : 'global-first'

  for (const file of files) {
    const urls = file.urls
      ? orderDownloadUrls(file.urls, region)
      : file.sources
        ? sourceOrder.flatMap((id) =>
            file.sources
              .filter((source) => source.source === id)
              .map((source) => resolveModelFileUrl(id, source.repo, source.remoteFile, source.revision))
          )
        : sourceOrder.map((id) => resolveModelFileUrl(id, file.repo, file.remoteFile))
    await withMirrorFallback(urls, signal, `${bundle.id}/${file.key}`, async (url) => {
      await writeBundleFile(file, url, path.join(installDir, file.relPath), signal, (fraction) =>
        onProgress?.((doneWeight + file.weight * fraction) / totalWeight)
      )
      if (file.urls && 'china' in file.urls) {
        region = url === file.urls.china ? 'china-first' : 'global-first'
      }
    })
    doneWeight += file.weight
    onProgress?.(doneWeight / totalWeight)
  }
}

async function writeBundleFile(
  file: BundleFile,
  url: string,
  dest: string,
  signal: AbortSignal,
  onProgress: (fraction: number) => void
): Promise<void> {
  const { derivation, sha256 } = file
  if (!derivation) {
    await streamToFileVerified(url, dest, { sha256, signal, onProgress })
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
