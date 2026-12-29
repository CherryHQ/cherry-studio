import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

import type { ReadEntry } from 'tar'

import { CHINA_NPM_REGISTRY, OFFICIAL_NPM_REGISTRY } from '@main/utils/packageRegistry'

import { downloadFile, type RangeDownloadOptions } from './downloadEngine'
import {
  applyGithubMirror,
  type DownloadSourcePreference,
  orderDownloadUrls,
  readInstallMirrorSettings
} from './modelSource'
import type { RuntimeArchive, SharedArtifact } from './runtimeArtifacts'
import {
  archiveFileName,
  archivePath,
  artifactStagingDir,
  installExtractedFiles,
  sweepArtifactStaging
} from './runtimeStorage'

/**
 * Acquisition of shared native runtimes published as npm packages. The whole tarball is
 * verified against one digest and the current platform's files are extracted from that
 * same verified stream, so nothing inside needs a checksum of its own.
 *
 * npmmirror.com is a byte-identical registry mirror, so mirror order is a reachability
 * choice only — the digest makes it irrelevant which one served the bytes.
 */
const NPM_REGISTRIES = {
  npmjs: OFFICIAL_NPM_REGISTRY,
  npmmirror: CHINA_NPM_REGISTRY
} as const

export type ArtifactRegistryId = keyof typeof NPM_REGISTRIES

export function artifactRegistryOrder(
  preference: DownloadSourcePreference
): [ArtifactRegistryId, ...ArtifactRegistryId[]] {
  return preference === 'china-first' ? ['npmmirror', 'npmjs'] : ['npmjs', 'npmmirror']
}

function tarballUrls(
  artifact: SharedArtifact,
  platform: RuntimeArchive,
  registryOrder: readonly ArtifactRegistryId[]
): string[] {
  const { githubMirror, npmRegistry } = readInstallMirrorSettings()
  if (platform.tarballUrls) {
    return applyGithubMirror(
      orderDownloadUrls(platform.tarballUrls, registryOrder[0] === 'npmmirror' ? 'china-first' : 'global-first'),
      githubMirror
    )
  }
  const fileName = archiveFileName(platform, artifact.version)
  const urls = registryOrder.map((id) => `${NPM_REGISTRIES[id]}/${platform.packageName}/-/${fileName}`)
  if (!npmRegistry) return urls
  const customUrl = `${npmRegistry}/${platform.packageName}/-/${fileName}`
  return urls.includes(customUrl) ? [customUrl, ...urls.filter((u) => u !== customUrl)] : [customUrl, ...urls]
}

export async function installRuntimeArchive(
  { artifact, archive }: { artifact: SharedArtifact; archive: RuntimeArchive },
  signal: AbortSignal,
  onProgress: ((fraction: number) => void) | undefined,
  registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]],
  rangeOptions?: RangeDownloadOptions
): Promise<void> {
  signal.throwIfAborted()
  const tmpDir = artifactStagingDir(artifact)
  const urls = tarballUrls(artifact, archive, registryOrder)
  const tarballPath = archivePath(artifact, archive)
  const extractDir = path.join(tmpDir, 'extract', archive.installSubdir)
  await fs.promises.mkdir(tmpDir, { recursive: true })
  try {
    await downloadFile({
      urls,
      target: artifact.id,
      destination: tarballPath,
      sha256: archive.tarballSha256,
      signal,
      sizeBytes: archive.downloadBytes,
      rangeOptions,
      onProgress,
      async onDiscardPartial() {
        const space = await fs.promises.statfs(tmpDir)
        if (space.bavail * space.bsize < (archive.downloadBytes ?? 0) + (archive.installedBytes ?? 0)) {
          throw Object.assign(new Error('Insufficient space for runtime restart'), { code: 'ENOSPC' })
        }
      }
    })
    signal.throwIfAborted()
    await extractPlatformFiles(tarballPath, extractDir, archive, signal)
    signal.throwIfAborted()
    await installExtractedFiles(artifact, extractDir, archive, signal)
  } finally {
    await sweepArtifactStaging(artifact, { chunkBytes: rangeOptions?.chunkBytes })
  }
}

/** Extracts only the current platform's files, flattened onto `extractDir` — the prefix
 * depth is exactly what has to be stripped for entries to land as bare filenames. */
async function extractPlatformFiles(
  tarballPath: string,
  extractDir: string,
  platform: RuntimeArchive,
  signal: AbortSignal
): Promise<void> {
  await fs.promises.mkdir(extractDir, { recursive: true })
  const wanted = new Set([platform.entryFile, ...platform.supportFiles])
  if (tarballPath.endsWith('.zip')) {
    const { default: StreamZip } = await import('node-stream-zip')
    const zip = new StreamZip.async({ file: tarballPath })
    try {
      for (const file of wanted) await zip.extract(platform.tarballPrefix + file, path.join(extractDir, file))
    } finally {
      await zip.close()
    }
    return
  }
  const { extract } = await import('tar')
  // node-tar refuses a link whose target is itself a link, which is how release archives
  // chain `lib.dylib -> lib.1.dylib -> lib.1.1.1.dylib`; such links are recreated below.
  const links: Array<{ name: string; target: string }> = []
  const options = {
    cwd: extractDir,
    strip: platform.tarballPrefix.split('/').filter(Boolean).length,
    filter: (entryPath: string, entry: ReadEntry | fs.Stats) => {
      const name = entryPath.slice(platform.tarballPrefix.length)
      if (!entryPath.startsWith(platform.tarballPrefix) || !wanted.has(name)) return false
      if ('type' in entry && entry.type === 'SymbolicLink') {
        links.push({ name, target: entry.linkpath ?? '' })
        return false
      }
      return true
    }
  }
  if (tarballPath.endsWith('.tar.xz')) {
    const { default: xz } = await import('xz-decompress')
    const source = fs.createReadStream(tarballPath, { signal })
    const decompressed = new xz.XzReadableStream(Readable.toWeb(source) as ReadableStream<Uint8Array>)
    await pipeline(Readable.fromWeb(decompressed as unknown as NodeReadableStream<Uint8Array>), extract(options), {
      signal
    })
  } else {
    await extract({ ...options, file: tarballPath })
  }
  for (const { name, target } of links) {
    if (!wanted.has(target)) throw new Error(`tarball link points outside the artifact: ${name} -> ${target}`)
    await fs.promises.symlink(target, path.join(extractDir, name))
  }
  for (const file of wanted) {
    if (!fs.existsSync(path.join(extractDir, file))) {
      throw new Error(`tarball is missing expected file: ${platform.tarballPrefix}${file}`)
    }
  }
}
