import type { DownloadUrls, ModelProvenance } from '@cherrystudio/provider-registry'
import { bundledLocalRuntimes } from '@cherrystudio/provider-registry/data'
import type { PathKey } from '@main/core/paths/pathRegistry'
import type { LOCAL_INFERENCE_RUNTIMES } from '@shared/data/presets/localModel'

/** `${process.platform}-${process.arch}`, e.g. `darwin-arm64`. */
export type PlatformKey = string

export function currentPlatformKey(): PlatformKey {
  return `${process.platform}-${process.arch}`
}

export type RuntimeAccelerator = 'cuda' | 'vulkan'

/** Each backend requires every archive listed for it. */
export interface RuntimeRelease {
  base: RuntimeArchive
  accelerators?: Partial<Record<RuntimeAccelerator, readonly RuntimeArchive[]>>
}

/** A pinned native runtime shared by models whose engines depend on it. */
export interface SharedArtifact {
  id: SharedArtifactId
  version: string
  minimumMacOS?: string
  installDirKey: PathKey
  /** Platforms this artifact ships binaries for. A missing entry means *unsupported*:
   * every bundle requiring it reads as `unsupported` there rather than offering a
   * download that could only fail (today darwin-x64, which onnxruntime-node skips). */
  platforms: Partial<Record<PlatformKey, RuntimeArchive & Pick<RuntimeRelease, 'accelerators'>>>
  provenance?: ModelProvenance
}

export type SharedArtifactId = (typeof LOCAL_INFERENCE_RUNTIMES)[number] | 'ffmpeg'

/** The files one platform needs, and where they sit inside the tarball. */
export interface RuntimeArchive {
  packageName: string
  tarballUrls?: DownloadUrls
  /** sha256 of the whole npm tarball. */
  tarballSha256: string
  downloadBytes?: number
  installedBytes?: number
  /** Tarball path prefix holding this platform's files, e.g. `package/bin/napi-v6/darwin/arm64/`.
   * Entries are flattened onto the install dir, so its depth is also the strip count. */
  tarballPrefix: string
  /** Where the flattened files land, relative to {@link SharedArtifact.installDirKey}.
   * Spelled out rather than derived from {@link tarballPrefix} because it is a layout
   * users already have on disk — changing it would silently orphan every install. */
  installSubdir: string
  /** The file consumers address the artifact by (the loadable native binding). */
  entryFile: string
  /** Everything else that must sit beside {@link entryFile} for it to load. */
  supportFiles: readonly string[]
}

function artifact<Id extends SharedArtifactId>(id: Id, installDirKey: PathKey) {
  return { ...bundledLocalRuntimes[id], id, installDirKey }
}

export const SHARED_ARTIFACTS = {
  ffmpeg: artifact('ffmpeg', 'feature.ffmpeg.binary'),
  'llama-server': artifact('llama-server', 'feature.llama_server.binary'),
  'mlx-node': artifact('mlx-node', 'feature.mlx.binary'),
  'onnxruntime-node': artifact('onnxruntime-node', 'feature.onnxruntime.binary'),
  'sherpa-onnx': artifact('sherpa-onnx', 'feature.sherpa_onnx.binary'),
  'node-llama-cpp': artifact('node-llama-cpp', 'feature.llama_cpp.binary')
} satisfies { [Id in SharedArtifactId]: SharedArtifact & { id: Id } }

export function getSharedArtifact(id: SharedArtifactId): SharedArtifact {
  return SHARED_ARTIFACTS[id]
}

/** Resolve the shipped platform matrix without probing hardware or inspecting local files. */
export function getRuntimeRelease(artifact: SharedArtifact, key = currentPlatformKey()): RuntimeRelease | undefined {
  const platform = artifact.platforms[key]
  if (!platform) return undefined
  const { accelerators, ...base } = platform
  return { base, accelerators }
}

export function runtimeArchives(release: RuntimeRelease): readonly RuntimeArchive[] {
  return [release.base, ...Object.values(release.accelerators ?? {}).flat()]
}

export function isArtifactSupported(artifact: SharedArtifact): boolean {
  if (!getRuntimeRelease(artifact)) return false
  return supportsMacOS(artifact.minimumMacOS)
}

export function supportsMacOS(minimumMacOS?: string) {
  if (process.platform !== 'darwin' || !minimumMacOS) return true
  const actual = process.getSystemVersion?.().split('.').map(Number)
  const required = minimumMacOS.split('.').map(Number)
  if (!actual || actual.some((part) => !Number.isFinite(part))) return false
  for (let index = 0; index < required.length; index += 1) {
    const difference = (actual[index] ?? 0) - required[index]
    if (difference !== 0) return difference > 0
  }
  return true
}
