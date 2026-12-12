import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { application } from '@application'

import { LOCAL_MODEL_BUNDLES } from '../catalog/catalog'
import type { BundleFile, ModelBundle } from '../catalog/types'
import { applyDerivation } from './derivations'
import { fetchTextVerified, streamToFileVerified, withMirrorFallback, writeFileAtomic } from './downloadEngine'
import { type ModelSourceId, orderDownloadUrls, resolveModelFileUrl } from './modelSource'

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
 * The source order is fixed for the run, so files cannot disagree about which mirror to
 * try first.
 */
export async function downloadBundleFiles(
  bundle: ModelBundle,
  files: readonly BundleFile[],
  options: BundleDownloadOptions
): Promise<void> {
  const { sourceOrder, signal, installDir, onProgress } = options
  const totalWeight = files.reduce((sum, file) => sum + file.weight, 0)
  let doneWeight = 0

  for (const file of files) {
    const remoteUrls = file.urls
      ? orderDownloadUrls(file.urls, sourceOrder[0] === 'modelscope' ? 'china-first' : 'global-first')
      : file.sources
        ? sourceOrder.flatMap((id) =>
            file.sources
              .filter((source) => source.source === id)
              .map((source) => resolveModelFileUrl(id, source.repo, source.remoteFile, source.revision))
          )
        : sourceOrder.map((id) => resolveModelFileUrl(id, file.repo, file.remoteFile))
    const urls = [...localSiblingFileUrls(bundle, file), ...remoteUrls]
    await withMirrorFallback(urls, signal, `${bundle.id}/${file.key}`, (url) =>
      writeBundleFile(file, url, path.join(installDir, file.relPath), signal, (fraction) =>
        onProgress?.((doneWeight + file.weight * fraction) / totalWeight)
      )
    )
    doneWeight += file.weight
    onProgress?.(doneWeight / totalWeight)
  }
}

function localSiblingFileUrls(bundle: ModelBundle, file: BundleFile): string[] {
  if (file.derivation) return []

  const urls: string[] = []
  const bundles: ModelBundle[] = Object.values(LOCAL_MODEL_BUNDLES)
  for (const sibling of bundles) {
    if (sibling.id === bundle.id) continue
    for (const candidate of sibling.files) {
      if (candidate.derivation || candidate.sha256 !== file.sha256) continue
      const installDir = path.join(application.getPath(sibling.installDirKey), sibling.installSubdir ?? '')
      const candidatePath = path.join(installDir, candidate.relPath)
      if (existsSync(candidatePath)) urls.push(pathToFileURL(candidatePath).href)
    }
  }
  return urls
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
