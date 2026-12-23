import type { DownloadUrls, ModelProvenance } from '@cherrystudio/provider-registry'
import type { PathKey } from '@main/core/paths/pathRegistry'
import type { LOCAL_INFERENCE_RUNTIMES } from '@shared/data/presets/localModel'

import ffmpegRelease from './ffmpegRelease.json'
import llamaServerRelease from './llamaServerRelease.json'
import mlxNodeRelease from './mlxNodeRelease.json'
import nodeLlamaDesktopRelease from './nodeLlamaDesktopRelease.json'
import sherpaRuntimeRelease from './sherpaRuntimeRelease.json'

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

const ONNXRUNTIME_NODE_TARBALL_SHA256 = '582c44aac00414a5580fe9dcbebcb12c8bf1cc703ab3507203455db842e168f9'

const mlxRuntimeReleaseUrl = `https://github.com/${mlxNodeRelease.runtime.repository}/releases/download/${mlxNodeRelease.runtime.tag}`
const mlxRuntimeMirrorUrl = `https://www.modelscope.cn/models/${mlxNodeRelease.runtime.modelscope.repo}/resolve/${mlxNodeRelease.runtime.modelscope.revision}`

export const SHARED_ARTIFACTS = {
  ffmpeg: {
    id: 'ffmpeg',
    version: '8.1.3-2',
    minimumMacOS: '12.0',
    installDirKey: 'feature.ffmpeg.binary',
    platforms: ffmpegRelease,
    provenance: {
      license: {
        spdx: 'GPL-3.0-or-later',
        url: 'https://github.com/jellyfin/jellyfin-ffmpeg/blob/v8.1.3-2/COPYING.GPLv3'
      },
      upstream: {
        url: 'https://github.com/jellyfin/jellyfin-ffmpeg',
        revision: '7250de8375a4959ac1c25c139ce9789fdac199fb'
      }
    }
  },
  'llama-server': {
    id: 'llama-server',
    version: '0.0.12892',
    minimumMacOS: '13.3',
    installDirKey: 'feature.llama_server.binary',
    platforms: llamaServerRelease,
    provenance: {
      license: { spdx: 'MIT', url: 'https://github.com/ggml-org/llama.cpp/blob/b12892/LICENSE' },
      upstream: { url: 'https://github.com/ggml-org/llama.cpp', revision: '7dca4a8daa01d1c040332dddd2cd236eab494e86' }
    }
  },
  'mlx-node': {
    id: 'mlx-node',
    version: mlxNodeRelease.sourceRevision,
    minimumMacOS: '26.2',
    installDirKey: 'feature.mlx.binary',
    provenance: {
      license: {
        spdx: 'MIT',
        url: `https://github.com/mlx-node/mlx-node/blob/${mlxNodeRelease.sourceRevision}/LICENSE`
      },
      upstream: { url: 'https://github.com/mlx-node/mlx-node', revision: mlxNodeRelease.sourceRevision }
    },
    platforms: {
      'darwin-arm64': {
        packageName: 'cherry-mlx-node',
        tarballUrls: {
          china: `${mlxRuntimeMirrorUrl}/${mlxNodeRelease.runtime.asset}`,
          global: `${mlxRuntimeReleaseUrl}/${mlxNodeRelease.runtime.asset}`
        },
        tarballSha256: mlxNodeRelease.runtime.sha256,
        tarballPrefix: 'runtime/',
        // The native files are unchanged; retain the directory of existing installations.
        installSubdir: 'mlx-node-5db3d24bc87a-r1/darwin/arm64',
        entryFile: mlxNodeRelease.runtime.entryFile,
        supportFiles: mlxNodeRelease.runtime.supportFiles
      }
    }
  },
  /** Native onnxruntime binding, downloaded on demand rather than bundled: the npm
   * package carries every platform's binaries, so shipping it would add hundreds of
   * MB to an installer for users who never touch a local model. `dist/binding.js` is
   * patched (patches/onnxruntime-node@1.25.1.patch) to load the copy fetched here via
   * `CHERRY_ONNXRUNTIME_BINDING_PATH`. `version` must match package.json's pin. */
  'onnxruntime-node': {
    id: 'onnxruntime-node',
    version: '1.25.1',
    installDirKey: 'feature.onnxruntime.binary',
    // No darwin-x64: onnxruntime-node ships no binding for it, so both bundles read
    // as `unsupported` on Intel Macs instead of offering a download that cannot work.
    platforms: {
      'darwin-arm64': {
        packageName: 'onnxruntime-node',
        tarballSha256: ONNXRUNTIME_NODE_TARBALL_SHA256,
        tarballPrefix: 'package/bin/napi-v6/darwin/arm64/',
        installSubdir: 'napi-v6/darwin/arm64',
        entryFile: 'onnxruntime_binding.node',
        supportFiles: ['libonnxruntime.1.25.1.dylib']
      },
      'linux-x64': {
        packageName: 'onnxruntime-node',
        tarballSha256: ONNXRUNTIME_NODE_TARBALL_SHA256,
        tarballPrefix: 'package/bin/napi-v6/linux/x64/',
        installSubdir: 'napi-v6/linux/x64',
        entryFile: 'onnxruntime_binding.node',
        supportFiles: ['libonnxruntime.so.1']
      },
      'linux-arm64': {
        packageName: 'onnxruntime-node',
        tarballSha256: ONNXRUNTIME_NODE_TARBALL_SHA256,
        tarballPrefix: 'package/bin/napi-v6/linux/arm64/',
        installSubdir: 'napi-v6/linux/arm64',
        entryFile: 'onnxruntime_binding.node',
        supportFiles: ['libonnxruntime.so.1']
      },
      'win32-x64': {
        packageName: 'onnxruntime-node',
        tarballSha256: ONNXRUNTIME_NODE_TARBALL_SHA256,
        tarballPrefix: 'package/bin/napi-v6/win32/x64/',
        installSubdir: 'napi-v6/win32/x64',
        entryFile: 'onnxruntime_binding.node',
        supportFiles: ['onnxruntime.dll', 'DirectML.dll', 'dxil.dll', 'dxcompiler.dll']
      },
      'win32-arm64': {
        packageName: 'onnxruntime-node',
        tarballSha256: ONNXRUNTIME_NODE_TARBALL_SHA256,
        tarballPrefix: 'package/bin/napi-v6/win32/arm64/',
        installSubdir: 'napi-v6/win32/arm64',
        entryFile: 'onnxruntime_binding.node',
        supportFiles: ['onnxruntime.dll', 'DirectML.dll', 'dxil.dll', 'dxcompiler.dll']
      }
    }
  },
  'sherpa-onnx': {
    id: 'sherpa-onnx',
    version: '2.0.3',
    installDirKey: 'feature.sherpa_onnx.binary',
    provenance: {
      license: {
        spdx: 'Apache-2.0',
        url: 'https://github.com/k2-fsa/sherpa-onnx/blob/38016c6e0622e90bf417c35e8b47e0eb805af417/LICENSE'
      },
      upstream: {
        url: 'https://github.com/k2-fsa/sherpa-onnx',
        revision: '38016c6e0622e90bf417c35e8b47e0eb805af417'
      }
    },
    // Version installSubdir per release so upgrades fetch matching native bindings instead of loading stale 1.13.6 binaries.
    platforms: {
      'darwin-arm64': {
        packageName: 'sherpa-onnx-darwin-arm64',
        tarballSha256: '7e48259845d72528d344a0a4ca4c2837af7a6ea111bf5604096707dc3d3e2ff8',
        tarballPrefix: 'package/',
        installSubdir: '2.0.3/darwin/arm64',
        entryFile: 'sherpa-onnx.node',
        supportFiles: ['libsherpa-onnx-c-api.dylib', 'libonnxruntime.dylib']
      },
      'darwin-x64': {
        packageName: 'sherpa-onnx-darwin-x64',
        tarballSha256: '0818d29eaff62b9f9f4e8c4042b8f73920562c31879ad33f9862c91dbda10571',
        tarballPrefix: 'package/',
        installSubdir: '2.0.3/darwin/x64',
        entryFile: 'sherpa-onnx.node',
        supportFiles: ['libsherpa-onnx-c-api.dylib', 'libonnxruntime.dylib']
      },
      'linux-x64': {
        packageName: 'sherpa-onnx-linux-x64',
        tarballSha256: '7db826dabf368aacc5bb63a918948d5aff206d01730c1153e5918ba67d705880',
        tarballPrefix: 'package/',
        installSubdir: '2.0.3/linux/x64',
        entryFile: 'sherpa-onnx.node',
        supportFiles: ['libsherpa-onnx-c-api.so', 'libonnxruntime.so']
      },
      'linux-arm64': {
        packageName: 'sherpa-onnx-linux-arm64',
        tarballSha256: '0d41c3b83cefc468990c718a276079a2d7a3c4eb8d3bf087cff0fbd71524d3c6',
        tarballPrefix: 'package/',
        installSubdir: '2.0.3/linux/arm64',
        entryFile: 'sherpa-onnx.node',
        supportFiles: ['libsherpa-onnx-c-api.so', 'libonnxruntime.so']
      },
      'win32-x64': {
        packageName: 'sherpa-onnx-win-x64',
        tarballSha256: 'a965ef89c99381d99e0ae45e94021df6e2bd4db47f5cf97914dbde2507f32191',
        tarballPrefix: 'package/',
        installSubdir: '2.0.3/win32/x64',
        entryFile: 'sherpa-onnx.node',
        supportFiles: ['onnxruntime_providers_shared.dll', 'onnxruntime.dll', 'sherpa-onnx-c-api.dll']
      },
      'win32-arm64': {
        packageName: sherpaRuntimeRelease.packageName,
        tarballSha256: sherpaRuntimeRelease.sha256,
        tarballPrefix: 'package/',
        installSubdir: '2.0.3/win32/arm64',
        entryFile: 'sherpa-onnx.node',
        supportFiles: [
          'onnxruntime_providers_shared.dll',
          'onnxruntime.dll',
          'sherpa-onnx-c-api.dll',
          'sherpa-onnx-cxx-api.dll',
          'LICENSE',
          'build-info.json'
        ]
      }
    }
  },
  /** llama.cpp prebuilt binaries for the `node-llama-cpp` JS loader (patched via
   * patches/node-llama-cpp@3.22.1.patch to read `CHERRY_NODE_LLAMA_CPP_BINS_DIR`). The loader
   * looks for `<binsDir>/<folder>/llama-addon.node`, so `installSubdir` must end in the
   * package's own bins folder name. `version` must match package.json's pin. */
  'node-llama-cpp': {
    id: 'node-llama-cpp',
    version: '3.22.1',
    // Every prebuilt binary is linked with LC_BUILD_VERSION minos 14.0.
    minimumMacOS: '14.0',
    installDirKey: 'feature.llama_cpp.binary',
    provenance: {
      license: {
        spdx: 'MIT',
        url: 'https://github.com/withcatai/node-llama-cpp/blob/0ad4a867b05f35def42ffc84d501e9a55077b531/LICENSE'
      },
      upstream: {
        url: 'https://github.com/withcatai/node-llama-cpp',
        revision: '0ad4a867b05f35def42ffc84d501e9a55077b531'
      }
    },
    platforms: {
      ...nodeLlamaDesktopRelease,
      'darwin-arm64': {
        packageName: '@node-llama-cpp/mac-arm64-metal',
        downloadBytes: 4_943_227,
        installedBytes: 14_877_819,
        tarballSha256: '6315f36a1af49e83a7535cdccffe2e633b70119e3ab96871853849efc9be9a93',
        tarballPrefix: 'package/bins/mac-arm64-metal/',
        installSubdir: '3.22.1/mac-arm64-metal',
        entryFile: 'llama-addon.node',
        supportFiles: [
          '_nlcBuildMetadata.json',
          'libggml-base.dylib',
          'libggml-blas.so',
          'libggml-cpu-apple_m1.so',
          'libggml-cpu-apple_m2_m3.so',
          'libggml-cpu-apple_m4.so',
          'libggml-metal.so',
          'libggml.metal.v0.5.0.dylib',
          'libllama-common.dylib',
          'libllama.metal.v0.5.0.dylib'
        ]
      }
    }
  }
} as const satisfies Record<SharedArtifactId, SharedArtifact>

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
  if (process.platform !== 'darwin' || !artifact.minimumMacOS) return true
  const actual = process.getSystemVersion?.().split('.').map(Number)
  const required = artifact.minimumMacOS.split('.').map(Number)
  if (!actual || actual.some((part) => !Number.isFinite(part))) return false
  for (let index = 0; index < required.length; index += 1) {
    const difference = (actual[index] ?? 0) - required[index]
    if (difference !== 0) return difference > 0
  }
  return true
}
