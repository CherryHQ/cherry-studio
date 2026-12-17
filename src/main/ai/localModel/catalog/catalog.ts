import { LOCAL_LLM_MODELS, type LocalLlmModel } from '@shared/data/presets/localLlm'
import {
  type BuiltinLocalModelBundleId,
  DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY,
  type LocalModelBundleId
} from '@shared/data/presets/localModel'

import chatCandidateReleases from './chatCandidateReleases.json'
import { localModelCloudCatalog } from './cloudCatalog'
import ffmpegRelease from './ffmpegRelease.json'
import kokoroRelease from './kokoro-v1.1.json'
import llamaServerRelease from './llamaServerRelease.json'
import mlxNodeRelease from './mlxNodeRelease.json'
import nodeLlamaDesktopRelease from './nodeLlamaDesktopRelease.json'
import qwen3AsrRelease from './qwen3AsrRelease.json'
import sherpaRuntimeRelease from './sherpaRuntimeRelease.json'
import type { ChatModelRuntime, ModelBundle, SharedArtifact, SharedArtifactId } from './types'

/**
 * Single source of truth for everything installable locally: which bundles exist,
 * what files they are made of, where those bytes come from and what they must hash
 * to. Data only — fetching lives in `../acquisition`, on-disk state in
 * `../installation/LocalModelStorageService`, mirror resolution in `../acquisition/modelSource`.
 *
 * Adding a model means adding an entry here; nothing else in the subsystem is
 * per-model. See `docs/dev/references/ai/local-models.md` for the checklist.
 *
 * ## Obtaining `sha256`
 * The upstream APIs publish the digest, so no download is needed:
 *   - HuggingFace: `GET /api/models/<repo>/tree/main?recursive=true` → `lfs.oid`
 *     (LFS files only — small files report a git blob SHA-1 instead).
 *   - ModelScope: `GET /api/v1/models/<repo>/repo/files?Revision=master` → `Sha256`.
 * Files with explicit sources below were confirmed byte-identical across the listed
 * immutable revisions, so one digest can safely serve all declared fallbacks.
 */

const ONNXRUNTIME_NODE_TARBALL_SHA256 = '582c44aac00414a5580fe9dcbebcb12c8bf1cc703ab3507203455db842e168f9'

const mlxRuntimeReleaseUrl = `https://github.com/${mlxNodeRelease.runtime.repository}/releases/download/${mlxNodeRelease.runtime.tag}`
const mlxModelReleaseUrl = `https://github.com/${mlxNodeRelease.model.repository}/releases/download/${mlxNodeRelease.model.tag}`
const mlxRuntimeMirrorUrl = `https://www.modelscope.cn/models/${mlxNodeRelease.runtime.modelscope.repo}/resolve/${mlxNodeRelease.runtime.modelscope.revision}`
const mlxModelMirrorUrl = `https://www.modelscope.cn/models/${mlxNodeRelease.model.modelscope.repo}/resolve/${mlxNodeRelease.model.modelscope.revision}`

const MULTIMODAL_CHAT_ARTIFACTS: SharedArtifactId[] = ['llama-server', 'ffmpeg']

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

function projector(
  repo: string,
  revision: string,
  filename: string,
  sizeBytes: number,
  sha256: string,
  modelScopeRevision?: string
): ModelBundle['files'][number] {
  return {
    key: 'projector',
    relPath: filename,
    sha256,
    minBytes: sizeBytes,
    sizeBytes,
    weight: Math.ceil(sizeBytes / 1_000_000),
    sources: [
      { source: 'huggingface', repo, revision, remoteFile: filename },
      { source: 'hf-mirror', repo, revision, remoteFile: filename },
      ...(modelScopeRevision
        ? [{ source: 'modelscope' as const, repo, revision: modelScopeRevision, remoteFile: filename }]
        : [])
    ]
  }
}

// Thinking-mode general settings from the Qwen3.5 and Qwen3.6 model cards.
const QWEN3_5_CHAT: ChatModelRuntime = {
  maxContextSize: 65_536,
  sampling: { temperature: 1, topP: 0.95, topK: 20, presencePenalty: 1.5 }
}

function ggufChatBundle(
  id: keyof typeof chatCandidateReleases,
  installDirKey: ModelBundle['installDirKey'],
  chat: ChatModelRuntime,
  mediaProjector?: ModelBundle['files'][number]
): ModelBundle {
  const release = chatCandidateReleases[id]
  return {
    id,
    capability: 'llm',
    installDirKey,
    runtime: { chat },
    requires: mediaProjector ? MULTIMODAL_CHAT_ARTIFACTS : ['node-llama-cpp'],
    provenance: {
      license: release.license,
      upstream: { url: 'https://huggingface.co/' + release.upstream, revision: release.upRevision }
    },
    files: [
      ...release.files.map((file, index): ModelBundle['files'][number] => ({
        key: index === 0 ? 'weights' : 'weights-' + (index + 1),
        relPath: file.remoteFile,
        sha256: file.sha256,
        minBytes: file.sizeBytes,
        sizeBytes: file.sizeBytes,
        weight: Math.ceil(file.sizeBytes / 1_000_000),
        sources: [
          { source: 'huggingface', repo: release.repo, revision: release.revision, remoteFile: file.remoteFile },
          { source: 'hf-mirror', repo: release.repo, revision: release.revision, remoteFile: file.remoteFile },
          { source: 'modelscope', repo: release.repo, revision: file.revisionModelscope, remoteFile: file.remoteFile }
        ]
      })),
      ...(mediaProjector ? [mediaProjector] : [])
    ]
  }
}

export const LOCAL_MODEL_BUNDLES = {
  'lfm2.5-1.2b-q4_k_m': ggufChatBundle('lfm2.5-1.2b-q4_k_m', 'feature.llm.lfm2_5_1_2b', {
    maxContextSize: 32_768,
    sampling: { temperature: 0.1, topP: 1, topK: 50, presencePenalty: 0 }
  }),
  'gemma-4-e4b-it-q4_0': ggufChatBundle(
    'gemma-4-e4b-it-q4_0',
    'feature.llm.gemma4_e4b',
    {
      maxContextSize: 65_536,
      sampling: { temperature: 1, topP: 0.95, topK: 64, presencePenalty: 0 }
    },
    projector(
      'ggml-org/gemma-4-E4B-it-GGUF',
      '8903cb408c7df39cde2ed15fac397e6d7be92951',
      'mmproj-gemma-4-E4B-it-Q8_0.gguf',
      559874848,
      '9257f21a0f5358204b4a612cff83fad2e56412f4f607f0049331ce60c0cf9d34',
      'faeb6ee609ec1e2f74cd4a81e30fe8dd2d51c439'
    )
  ),
  'gpt-oss-20b-mxfp4': ggufChatBundle('gpt-oss-20b-mxfp4', 'feature.llm.gpt_oss_20b', {
    maxContextSize: 65_536,
    sampling: { temperature: 1, topP: 1, topK: 0, presencePenalty: 0 }
  }),
  'qwen3.8-flash-next-iq4_nl': ggufChatBundle(
    'qwen3.8-flash-next-iq4_nl',
    'feature.llm.qwen3_8_flash_next',
    {
      maxContextSize: 65_536,
      sampling: { temperature: 1, topP: 0.95, topK: 20, presencePenalty: 0 }
    },
    projector(
      'ggml-org/Qwen3.8-Flash-Next-GGUF',
      'a3e717e66206086bffa2be26abbbf22e84e93f36',
      'mmproj-Qwen3.8-Flash-Next-Q8_0.gguf',
      616703104,
      'b2e9b5e4a44c107f8867e67dbf09b607fd99ae33c1a97a60a6720aeb252a9dad',
      '4f9ee6ace22d4363e66d687fd8455651c3ca2e9c'
    )
  ),
  'kokoro-multi-lang-v1.1': {
    id: 'kokoro-multi-lang-v1.1',
    capability: 'tts',
    installDirKey: 'feature.tts.kokoro',
    requires: ['sherpa-onnx'],
    runtime: { architecture: 'kokoro' },
    provenance: {
      license: {
        spdx: 'Apache-2.0',
        url: `https://huggingface.co/${kokoroRelease.repo}/blob/${kokoroRelease.revision}/LICENSE`
      },
      upstream: {
        url: 'https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh',
        revision: '01e7505bd6a7a2ac4975463114c3a7650a9f7218'
      },
      conversion: {
        url: `https://huggingface.co/${kokoroRelease.repo}`,
        revision: kokoroRelease.revision,
        license: {
          spdx: 'Apache-2.0',
          url: `https://huggingface.co/${kokoroRelease.repo}/blob/${kokoroRelease.revision}/LICENSE`
        }
      }
    },
    files: kokoroRelease.files.map((file) => ({
      key: file.relPath,
      relPath: file.relPath,
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
      minBytes: file.sizeBytes,
      weight: Math.max(0.01, file.sizeBytes / 1_000_000),
      sources: [
        { source: 'huggingface', repo: kokoroRelease.repo, revision: kokoroRelease.revision, remoteFile: file.relPath },
        { source: 'hf-mirror', repo: kokoroRelease.repo, revision: kokoroRelease.revision, remoteFile: file.relPath },
        {
          source: 'modelscope',
          repo: kokoroRelease.modelscope.repo,
          revision: kokoroRelease.modelscope.revision,
          remoteFile: file.relPath
        }
      ]
    }))
  },
  'qwen3-asr-1.7b-8bit': {
    id: 'qwen3-asr-1.7b-8bit',
    capability: 'asr',
    installDirKey: 'feature.asr.qwen3',
    requires: ['mlx-node'],
    runtime: { architecture: 'qwen3-asr' },
    provenance: {
      license: { spdx: 'Apache-2.0', url: 'https://huggingface.co/Qwen/Qwen3-ASR-1.7B-hf' },
      upstream: { url: `https://huggingface.co/${qwen3AsrRelease.upstream}`, revision: qwen3AsrRelease.modelRevision },
      conversion: {
        url: 'https://github.com/mlx-node/mlx-node',
        revision: qwen3AsrRelease.sourceRevision,
        license: { spdx: 'Apache-2.0', url: 'https://huggingface.co/Qwen/Qwen3-ASR-1.7B-hf' }
      }
    },
    files: qwen3AsrRelease.files.map((file) => ({
      key: file.relPath,
      relPath: file.relPath,
      urls: {
        china: `https://www.modelscope.cn/models/${qwen3AsrRelease.modelscope.repo}/resolve/${qwen3AsrRelease.modelscope.revision}/${file.relPath}`,
        global: `https://github.com/${qwen3AsrRelease.repository}/releases/download/${qwen3AsrRelease.tag}/${file.asset}`
      },
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
      minBytes: file.sizeBytes,
      weight: Math.max(1, Math.round(file.sizeBytes / 1_000_000))
    }))
  },
  'qwen3-tts-0.6b-customvoice-8bit': {
    id: 'qwen3-tts-0.6b-customvoice-8bit',
    capability: 'tts',
    installDirKey: 'feature.tts.qwen3',
    requires: ['mlx-node'],
    runtime: { architecture: 'qwen3-tts' },
    provenance: {
      license: { spdx: 'Apache-2.0', url: 'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice' },
      upstream: {
        url: 'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
        revision: mlxNodeRelease.modelRevision
      },
      conversion: {
        url: 'https://github.com/mlx-node/mlx-node',
        revision: mlxNodeRelease.sourceRevision,
        license: { spdx: 'Apache-2.0', url: 'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice' }
      }
    },
    files: mlxNodeRelease.model.files.map((file) => ({
      key: file.relPath,
      relPath: file.relPath,
      urls: {
        china: `${mlxModelMirrorUrl}/${file.relPath}`,
        global: `${mlxModelReleaseUrl}/${file.asset}`
      },
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
      minBytes: file.sizeBytes,
      weight: Math.max(1, Math.round(file.sizeBytes / 1_000_000))
    }))
  },
  /** Text embedding for the knowledge base. The four files are what transformers.js
   * needs to load the q8 weights offline; the repo's other quantizations are not fetched. */
  'qwen3-embedding-0.6b': {
    id: 'qwen3-embedding-0.6b',
    capability: 'embedding',
    installDirKey: 'feature.embedding.models',
    // transformers.js loads a model from the directory holding its config.json, and
    // earlier releases let it name that directory after the repo. Keeping the same layout
    // is what lets existing installs upgrade without re-fetching 614MB.
    installSubdir: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
    // ModelScope downloads used to nest one more level, because transformers.js appends
    // any revision that is not `main`.
    legacyInstallSubdir: 'onnx-community/Qwen3-Embedding-0.6B-ONNX/master',
    requires: ['onnxruntime-node'],
    runtime: { dtype: 'q8' },
    files: [
      {
        key: 'config',
        relPath: 'config.json',
        repo: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
        remoteFile: 'config.json',
        sha256: '66a10929782f3c9a3cd5dec90e2a95c60e05736134a63cd54479eeae80bed175',
        sizeBytes: 1_576,
        minBytes: 500,
        weight: 1
      },
      {
        key: 'tokenizerConfig',
        relPath: 'tokenizer_config.json',
        repo: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
        remoteFile: 'tokenizer_config.json',
        sha256: '977648852447cb6587327ff3205b0a84cf2fc9f05621d6c8e88a497caafab2e1',
        sizeBytes: 9_731,
        minBytes: 1_000,
        weight: 1
      },
      {
        key: 'tokenizer',
        relPath: 'tokenizer.json',
        repo: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
        remoteFile: 'tokenizer.json',
        sha256: 'def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a',
        sizeBytes: 11_423_705,
        minBytes: 1_000_000,
        weight: 11
      },
      {
        key: 'weights',
        // Nested under `onnx/` because transformers.js resolves a model's weights
        // relative to the directory holding config.json.
        relPath: 'onnx/model_quantized.onnx',
        repo: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
        remoteFile: 'onnx/model_quantized.onnx',
        sha256: '87cd124e0ef1fd1f223ebc283efccbaeac386d0b08344701c46975d0657b591f',
        sizeBytes: 613_527_631,
        minBytes: 100_000_000,
        weight: 585
      }
    ]
  },
  /** PaddleOCR PP-OCRv6 medium — detection + recognition weights plus the character
   * dictionary parsed out of the recognition model's config. */
  'pp-ocrv6-medium': {
    id: 'pp-ocrv6-medium',
    capability: 'ocr',
    installDirKey: 'feature.ocr.paddleocr',
    requires: ['onnxruntime-node'],
    files: [
      {
        key: 'detection',
        relPath: 'PP-OCRv6_medium_det.onnx',
        repo: 'PaddlePaddle/PP-OCRv6_medium_det_onnx',
        remoteFile: 'inference.onnx',
        sha256: 'eb13b44b25bb36f89528b68720af8a61d9cf381176107f465db1757b65d086e1',
        sizeBytes: 62_032_837,
        minBytes: 1_000_000,
        weight: 59
      },
      {
        key: 'recognition',
        relPath: 'PP-OCRv6_medium_rec.onnx',
        repo: 'PaddlePaddle/PP-OCRv6_medium_rec_onnx',
        remoteFile: 'inference.onnx',
        sha256: '9c09abf0957f7968c7586464b7397b84ad2387a0497a351af40e9acc71b673ba',
        sizeBytes: 76_554_979,
        minBytes: 1_000_000,
        weight: 73
      },
      {
        // The `*_onnx` repos publish no standalone dictionary — it is embedded in the
        // recognition model's `inference.yml` under `PostProcess.character_dict`, so
        // the fetched config is parsed into the ~75KB file ppu-paddle-ocr reads.
        key: 'dictionary',
        relPath: 'ppocrv6_dict.txt',
        repo: 'PaddlePaddle/PP-OCRv6_medium_rec_onnx',
        remoteFile: 'inference.yml',
        sha256: '991b700facf5b50a7de193468207d5f4255b538dde0d312ae3b7c7a9b6873129',
        sizeBytes: 150_580,
        minBytes: 10_000,
        weight: 1,
        derivation: 'paddle_dict_from_inference_yml'
      }
    ]
  },
  'funasr-nano-int8': {
    id: 'funasr-nano-int8',
    capability: 'asr',
    installDirKey: 'feature.asr.funasr',
    requires: ['sherpa-onnx'],
    runtime: { architecture: 'funasr-nano' },
    provenance: {
      license: {
        spdx: 'Apache-2.0',
        url: 'https://huggingface.co/FunAudioLLM/Fun-ASR-Nano-2512/blob/272c57b82523ada6fd87095e955f8e29100979ab/README.md'
      },
      upstream: {
        url: 'https://huggingface.co/FunAudioLLM/Fun-ASR-Nano-2512/tree/272c57b82523ada6fd87095e955f8e29100979ab',
        revision: '272c57b82523ada6fd87095e955f8e29100979ab'
      },
      conversion: {
        url: 'https://www.modelscope.cn/models/zengshuishui/FunASR-nano-onnx',
        revision: 'ce0975f2a7a8ad6441223db59ce6e1362295ddfe',
        license: {
          spdx: 'Apache-2.0',
          url: 'https://www.modelscope.cn/models/zengshuishui/FunASR-nano-onnx'
        }
      }
    },
    files: [
      {
        key: 'encoder',
        relPath: 'encoder_adaptor.int8.onnx',
        sha256: 'f36dea2e30fbc33b5db1d7a7265cc976c5e5586c77b042d5adb1ad27c72db422',
        sizeBytes: 237_792_748,
        minBytes: 150_000_000,
        weight: 238,
        sources: [
          {
            source: 'huggingface',
            repo: 'csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30',
            revision: '6f16bd378457e13f36ccf3910df9017f96c346fb',
            remoteFile: 'encoder_adaptor.int8.onnx'
          },
          {
            source: 'hf-mirror',
            repo: 'csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30',
            revision: '6f16bd378457e13f36ccf3910df9017f96c346fb',
            remoteFile: 'encoder_adaptor.int8.onnx'
          },
          {
            source: 'modelscope',
            repo: 'zengshuishui/FunASR-nano-onnx',
            revision: '2f25d8e45c1534925cda6a4977d497f383b01535',
            remoteFile: 'encoder_adaptor.int8.onnx'
          }
        ]
      },
      {
        key: 'llm',
        // A distinct path makes existing installs fetch the compat weights instead of
        // accepting the old decoder, whose size also passes the readiness floor.
        relPath: 'llm.int8.compat.onnx',
        sha256: '7f0c5a508b41474b1b1ec1cdbdefafd2cf8b3642c6915a0a425265b7b7d2c960',
        sizeBytes: 600_339_316,
        minBytes: 400_000_000,
        weight: 600,
        sources: [
          {
            source: 'modelscope',
            repo: 'zengshuishui/FunASR-nano-onnx',
            revision: 'ce0975f2a7a8ad6441223db59ce6e1362295ddfe',
            remoteFile: 'llm_int8_compat/llm.int8.onnx'
          }
        ]
      },
      {
        key: 'embedding',
        relPath: 'embedding.int8.onnx',
        sha256: '95e61cd0c9c3b9543339a4cf973c95c116815e745ccc1e0285cbd81f76d18644',
        sizeBytes: 155_584_380,
        minBytes: 100_000_000,
        weight: 156,
        sources: [
          {
            source: 'huggingface',
            repo: 'csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30',
            revision: '6f16bd378457e13f36ccf3910df9017f96c346fb',
            remoteFile: 'embedding.int8.onnx'
          },
          {
            source: 'hf-mirror',
            repo: 'csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30',
            revision: '6f16bd378457e13f36ccf3910df9017f96c346fb',
            remoteFile: 'embedding.int8.onnx'
          },
          {
            source: 'modelscope',
            repo: 'zengshuishui/FunASR-nano-onnx',
            revision: '2f25d8e45c1534925cda6a4977d497f383b01535',
            remoteFile: 'embedding.int8.onnx'
          }
        ]
      },
      {
        key: 'tokenizerVocab',
        relPath: 'Qwen3-0.6B/tokenizer.json',
        sha256: 'aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4',
        sizeBytes: 11_422_654,
        minBytes: 5_000_000,
        weight: 11,
        sources: [
          {
            source: 'huggingface',
            repo: 'csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30',
            revision: '6f16bd378457e13f36ccf3910df9017f96c346fb',
            remoteFile: 'Qwen3-0.6B/tokenizer.json'
          },
          {
            source: 'hf-mirror',
            repo: 'csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30',
            revision: '6f16bd378457e13f36ccf3910df9017f96c346fb',
            remoteFile: 'Qwen3-0.6B/tokenizer.json'
          },
          {
            source: 'modelscope',
            repo: 'zengshuishui/FunASR-nano-onnx',
            revision: '2f25d8e45c1534925cda6a4977d497f383b01535',
            remoteFile: 'Qwen3-0.6B/tokenizer.json'
          }
        ]
      },
      {
        key: 'tokenizerBpeVocab',
        relPath: 'Qwen3-0.6B/vocab.json',
        sha256: 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910',
        sizeBytes: 2_776_833,
        minBytes: 1_000_000,
        weight: 3,
        sources: [
          {
            source: 'huggingface',
            repo: 'csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30',
            revision: '6f16bd378457e13f36ccf3910df9017f96c346fb',
            remoteFile: 'Qwen3-0.6B/vocab.json'
          },
          {
            source: 'hf-mirror',
            repo: 'csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30',
            revision: '6f16bd378457e13f36ccf3910df9017f96c346fb',
            remoteFile: 'Qwen3-0.6B/vocab.json'
          },
          {
            source: 'modelscope',
            repo: 'zengshuishui/FunASR-nano-onnx',
            revision: '2f25d8e45c1534925cda6a4977d497f383b01535',
            remoteFile: 'Qwen3-0.6B/vocab.json'
          }
        ]
      },
      {
        key: 'tokenizerBpeMerges',
        relPath: 'Qwen3-0.6B/merges.txt',
        sha256: '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5',
        sizeBytes: 1_671_853,
        minBytes: 500_000,
        weight: 2,
        sources: [
          {
            source: 'huggingface',
            repo: 'csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30',
            revision: '6f16bd378457e13f36ccf3910df9017f96c346fb',
            remoteFile: 'Qwen3-0.6B/merges.txt'
          },
          {
            source: 'hf-mirror',
            repo: 'csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30',
            revision: '6f16bd378457e13f36ccf3910df9017f96c346fb',
            remoteFile: 'Qwen3-0.6B/merges.txt'
          },
          {
            source: 'modelscope',
            repo: 'zengshuishui/FunASR-nano-onnx',
            revision: '2f25d8e45c1534925cda6a4977d497f383b01535',
            remoteFile: 'Qwen3-0.6B/merges.txt'
          }
        ]
      },
      {
        key: 'voiceActivityDetector',
        relPath: 'silero_vad.onnx',
        sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
        sizeBytes: 1_807_522,
        minBytes: 1_000_000,
        weight: 2,
        sources: [
          {
            source: 'huggingface',
            repo: 'csukuangfj/vad',
            revision: 'fba88cd2e921609e7675c3aaf51e0b9b295da4bc',
            remoteFile: 'silero_vad.onnx'
          },
          {
            source: 'hf-mirror',
            repo: 'csukuangfj/vad',
            revision: 'fba88cd2e921609e7675c3aaf51e0b9b295da4bc',
            remoteFile: 'silero_vad.onnx'
          },
          {
            source: 'modelscope',
            repo: 'manyeyes/silero-vad-onnx',
            revision: '2df0657b173bba4dc2ea97e51ef496aee5596cf2',
            remoteFile: 'silero_vad.onnx'
          }
        ]
      }
    ]
  },
  'qwen3.5-4b-q4_k_m': {
    id: 'qwen3.5-4b-q4_k_m',
    capability: 'llm',
    installDirKey: 'feature.llm.qwen3_5_4b',
    requires: MULTIMODAL_CHAT_ARTIFACTS,
    runtime: {
      chat: {
        maxContextSize: 65_536,
        // Thinking-mode general settings from the Qwen3.5 model card.
        sampling: { temperature: 1, topP: 0.95, topK: 20, presencePenalty: 1.5 }
      }
    },
    provenance: {
      license: {
        spdx: 'Apache-2.0',
        url: 'https://huggingface.co/Qwen/Qwen3.5-4B/blob/851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a/LICENSE'
      },
      upstream: {
        url: 'https://huggingface.co/Qwen/Qwen3.5-4B',
        revision: '851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a'
      },
      conversion: {
        url: 'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF',
        revision: 'e87f176479d0855a907a41277aca2f8ee7a09523',
        license: {
          spdx: 'Apache-2.0',
          url: 'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/tree/e87f176479d0855a907a41277aca2f8ee7a09523'
        }
      }
    },
    files: [
      {
        key: 'weights',
        relPath: 'Qwen3.5-4B-Q4_K_M.gguf',
        sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
        sizeBytes: 2_740_937_888,
        minBytes: 2_740_937_888,
        weight: 2741,
        sources: [
          {
            source: 'modelscope',
            repo: 'unsloth/Qwen3.5-4B-GGUF',
            revision: '167b4afc359863325cb4164418c715421b4e9118',
            remoteFile: 'Qwen3.5-4B-Q4_K_M.gguf'
          },
          {
            source: 'hf-mirror',
            repo: 'unsloth/Qwen3.5-4B-GGUF',
            revision: 'e87f176479d0855a907a41277aca2f8ee7a09523',
            remoteFile: 'Qwen3.5-4B-Q4_K_M.gguf'
          },
          {
            source: 'huggingface',
            repo: 'unsloth/Qwen3.5-4B-GGUF',
            revision: 'e87f176479d0855a907a41277aca2f8ee7a09523',
            remoteFile: 'Qwen3.5-4B-Q4_K_M.gguf'
          }
        ]
      },
      projector(
        'unsloth/Qwen3.5-4B-GGUF',
        'e87f176479d0855a907a41277aca2f8ee7a09523',
        'mmproj-F16.gguf',
        672423616,
        'cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864',
        '167b4afc359863325cb4164418c715421b4e9118'
      )
    ]
  },
  'qwen3.5-9b-q4_k_m': {
    id: 'qwen3.5-9b-q4_k_m',
    capability: 'llm',
    installDirKey: 'feature.llm.qwen3_5_9b',
    requires: MULTIMODAL_CHAT_ARTIFACTS,
    runtime: {
      chat: {
        maxContextSize: 65_536,
        sampling: { temperature: 1, topP: 0.95, topK: 20, presencePenalty: 1.5 }
      }
    },
    provenance: {
      license: {
        spdx: 'Apache-2.0',
        url: 'https://huggingface.co/Qwen/Qwen3.5-9B/blob/c202236235762e1c871ad0ccb60c8ee5ba337b9a/LICENSE'
      },
      upstream: {
        url: 'https://huggingface.co/Qwen/Qwen3.5-9B',
        revision: 'c202236235762e1c871ad0ccb60c8ee5ba337b9a'
      },
      conversion: {
        url: 'https://huggingface.co/unsloth/Qwen3.5-9B-GGUF',
        revision: '3885219b6810b007914f3a7950a8d1b469d598a5',
        license: {
          spdx: 'Apache-2.0',
          url: 'https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/tree/3885219b6810b007914f3a7950a8d1b469d598a5'
        }
      }
    },
    files: [
      {
        key: 'weights',
        relPath: 'Qwen3.5-9B-Q4_K_M.gguf',
        sha256: '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8',
        sizeBytes: 5_680_522_464,
        minBytes: 5_680_522_464,
        weight: 5681,
        sources: [
          {
            source: 'modelscope',
            repo: 'unsloth/Qwen3.5-9B-GGUF',
            revision: 'ae90f0d1c1be2b9250b0ef68265615f6fe3c777b',
            remoteFile: 'Qwen3.5-9B-Q4_K_M.gguf'
          },
          {
            source: 'hf-mirror',
            repo: 'unsloth/Qwen3.5-9B-GGUF',
            revision: '3885219b6810b007914f3a7950a8d1b469d598a5',
            remoteFile: 'Qwen3.5-9B-Q4_K_M.gguf'
          },
          {
            source: 'huggingface',
            repo: 'unsloth/Qwen3.5-9B-GGUF',
            revision: '3885219b6810b007914f3a7950a8d1b469d598a5',
            remoteFile: 'Qwen3.5-9B-Q4_K_M.gguf'
          }
        ]
      },
      projector(
        'unsloth/Qwen3.5-9B-GGUF',
        '3885219b6810b007914f3a7950a8d1b469d598a5',
        'mmproj-F16.gguf',
        918166080,
        'f70dc3509053962b0d0d3ee8a7eacebf5d60aa560cad78254ae8698516ae029f',
        'ae90f0d1c1be2b9250b0ef68265615f6fe3c777b'
      )
    ]
  },
  // Measured on Radeon 890M (Vulkan): Q4_0 generates 8–10% faster than Q4_K_M.
  'qwen3.5-4b-q4_0': {
    ...ggufChatBundle(
      'qwen3.5-4b-q4_0',
      'feature.llm.qwen3_5_4b_q4_0',
      QWEN3_5_CHAT,
      projector(
        'unsloth/Qwen3.5-4B-GGUF',
        'e87f176479d0855a907a41277aca2f8ee7a09523',
        'mmproj-F16.gguf',
        672423616,
        'cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864',
        '167b4afc359863325cb4164418c715421b4e9118'
      )
    ),
    tunedFor: 'amd'
  },
  'qwen3.5-9b-q4_0': {
    ...ggufChatBundle(
      'qwen3.5-9b-q4_0',
      'feature.llm.qwen3_5_9b_q4_0',
      QWEN3_5_CHAT,
      projector(
        'unsloth/Qwen3.5-9B-GGUF',
        '3885219b6810b007914f3a7950a8d1b469d598a5',
        'mmproj-F16.gguf',
        918166080,
        'f70dc3509053962b0d0d3ee8a7eacebf5d60aa560cad78254ae8698516ae029f',
        'ae90f0d1c1be2b9250b0ef68265615f6fe3c777b'
      )
    ),
    tunedFor: 'amd'
  },
  // Measured at about 25 tok/s on Ryzen AI 9 HX 470 with Radeon 890M (Vulkan).
  'qwen3.6-35b-a3b-iq4_xs': {
    ...ggufChatBundle(
      'qwen3.6-35b-a3b-iq4_xs',
      'feature.llm.qwen3_6_35b_a3b',
      QWEN3_5_CHAT,
      projector(
        'unsloth/Qwen3.6-35B-A3B-GGUF',
        'a483e9e6cbd595906af30beda3187c2663a1118c',
        'mmproj-F16.gguf',
        899283680,
        '8971ee4f331ff0a4c609374f32984b3d4e6dc086c0aa35f1d637fad1829e887f',
        'a2a9fd3585d658243e64acd133f247980392f82b'
      )
    ),
    tunedFor: 'amd'
  }
} as const satisfies Record<BuiltinLocalModelBundleId, ModelBundle>

export const ALL_MODEL_BUNDLE_IDS = Object.keys(LOCAL_MODEL_BUNDLES) as readonly BuiltinLocalModelBundleId[]

export function getModelBundle(id: LocalModelBundleId): ModelBundle {
  if (Object.hasOwn(LOCAL_MODEL_BUNDLES, id)) {
    return (LOCAL_MODEL_BUNDLES as Record<string, ModelBundle>)[id]
  }
  const dynamic = localModelCloudCatalog.getDynamicBundle(id)
  if (dynamic) return dynamic
  throw new Error(`Unknown local model bundle: ${id}`)
}

export function getAllKnownModelBundles(): ModelBundle[] {
  return [
    ...ALL_MODEL_BUNDLE_IDS.map((id) => LOCAL_MODEL_BUNDLES[id]),
    ...localModelCloudCatalog.getDynamicModels().map((item) => item.bundle)
  ]
}

export function resolveLocalLlmModel(id: LocalModelBundleId): LocalLlmModel | undefined {
  return LOCAL_LLM_MODELS.find((entry) => entry.bundleId === id) ?? localModelCloudCatalog.getDynamicLlmModel(id)
}

export function getSharedArtifact(id: SharedArtifactId): SharedArtifact {
  return SHARED_ARTIFACTS[id]
}

/** Recommended bundle for consumers without explicit model selection. */
export function defaultBundleForCapability(capability: ModelBundle['capability']): ModelBundle {
  return getModelBundle(DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY[capability])
}

/** The transformers.js quantization selector for a bundle's weights. Throws when the
 * bundle declares none, which for a bundle loaded through transformers.js is a catalog
 * bug — the alternative is silently loading a different quantization than was downloaded. */
export function bundleDtype(bundle: ModelBundle): string {
  const dtype = bundle.runtime?.dtype
  if (!dtype) throw new Error(`bundle "${bundle.id}" declares no runtime dtype`)
  return dtype
}

/** One file of a bundle by its stable {@link BundleFile.key}. Throws on an unknown key
 * so a renamed file surfaces at the call site instead of as a silent `undefined` path. */
export function bundleFile(bundle: ModelBundle, key: string): ModelBundle['files'][number] {
  const file = bundle.files.find((entry) => entry.key === key)
  if (!file) throw new Error(`bundle "${bundle.id}" has no file with key "${key}"`)
  return file
}
