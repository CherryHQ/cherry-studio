// These archives are pinned to the JS loaders shipped with the app. Never publish them as remote overrides.
const MLX_NODE_REVISION = '5166e5b765f1c5b01cfe70188f35fffd1d2950ea'
const MLX_NODE_VERSION = '0.0.38'
const ONNXRUNTIME_NODE_TARBALL_SHA256 = '582c44aac00414a5580fe9dcbebcb12c8bf1cc703ab3507203455db842e168f9'

export const localRuntimes = {
  ffmpeg: {
    version: '8.1.3-2',
    minimumMacOS: '12.0',
    platforms: {
      'linux-x64': {
        packageName: '@cherrystudio/ffmpeg-linux-x64',
        tarballSha256: '94f295dd3e858373053e6a0a8b4c611deb72b445545c2f81f52e8c9e69d488f7',
        downloadBytes: 85543364,
        installedBytes: 219615920,
        tarballPrefix: 'package/',
        installSubdir: '8.1.3-2/linux-x64',
        entryFile: 'ffmpeg',
        supportFiles: ['ffprobe']
      },
      'darwin-arm64': {
        packageName: '@cherrystudio/ffmpeg-darwin-arm64',
        tarballSha256: 'bbcb8b760a5b57cbf14206bab86a309e8233f00d42e61133a9ac5631bcfdfe23',
        downloadBytes: 52076526,
        installedBytes: 114356080,
        tarballPrefix: 'package/',
        installSubdir: '8.1.3-2/darwin-arm64',
        entryFile: 'ffmpeg',
        supportFiles: ['ffprobe']
      },
      'win32-x64': {
        packageName: '@cherrystudio/ffmpeg-win32-x64',
        tarballSha256: '6b623c804fb0c43b701dee53bc69c457b5763d839b5156b10c61f3d52981903e',
        downloadBytes: 69880891,
        installedBytes: 185777664,
        tarballPrefix: 'package/',
        installSubdir: '8.1.3-2/win32-x64',
        entryFile: 'ffmpeg.exe',
        supportFiles: ['ffprobe.exe']
      }
    },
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
    version: '0.0.12892',
    minimumMacOS: '13.3',
    platforms: {
      'darwin-arm64': {
        packageName: '@cherrystudio/llama-server-darwin-arm64',
        tarballSha256: 'feeb8c54f5b2c426af8f5331cab6f8aea164e61e39b8746fe8cf8db2afd15a11',
        downloadBytes: 12814739,
        installedBytes: 32915246,
        tarballPrefix: 'package/',
        installSubdir: 'b12892/darwin-arm64',
        entryFile: 'llama-server',
        supportFiles: [
          'LICENSE',
          'libggml-base.1.dylib',
          'libggml-blas.1.dylib',
          'libggml-cpu.1.dylib',
          'libggml-metal.1.dylib',
          'libggml-rpc.1.dylib',
          'libggml.1.dylib',
          'libllama-common.1.dylib',
          'libllama-server-impl.dylib',
          'libllama.1.dylib',
          'libmtmd.1.dylib'
        ]
      },
      'win32-x64': {
        packageName: '@cherrystudio/llama-server-win32-x64',
        tarballSha256: '69e7a68a7753cea336dc7de599930804332fcdf6386d0dacac5cc79911e2138f',
        downloadBytes: 34542497,
        installedBytes: 97163549,
        tarballPrefix: 'package/',
        installSubdir: 'b12892/win32-x64',
        entryFile: 'llama-server.exe',
        supportFiles: [
          'LICENSE-LLVM-OpenMP',
          'ggml-base.dll',
          'ggml-cpu-alderlake.dll',
          'ggml-cpu-cannonlake.dll',
          'ggml-cpu-cascadelake.dll',
          'ggml-cpu-cooperlake.dll',
          'ggml-cpu-haswell.dll',
          'ggml-cpu-icelake.dll',
          'ggml-cpu-ivybridge.dll',
          'ggml-cpu-piledriver.dll',
          'ggml-cpu-sandybridge.dll',
          'ggml-cpu-sapphirerapids.dll',
          'ggml-cpu-skylakex.dll',
          'ggml-cpu-sse42.dll',
          'ggml-cpu-x64.dll',
          'ggml-cpu-zen4.dll',
          'ggml-vulkan.dll',
          'ggml.dll',
          'libomp.dll',
          'llama-common.dll',
          'llama-server-impl.dll',
          'llama.dll',
          'mtmd.dll'
        ],
        accelerators: {
          cuda: [
            {
              packageName: 'cudart-llama-bin-win-cuda-12.4-x64',
              tarballUrls: [
                'https://github.com/ggml-org/llama.cpp/releases/download/b12892/cudart-llama-bin-win-cuda-12.4-x64.zip'
              ],
              tarballSha256: '8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6',
              downloadBytes: 391443627,
              installedBytes: 574138880,
              tarballPrefix: '',
              installSubdir: 'b12892/win32-x64/cuda/runtime',
              entryFile: 'cudart64_12.dll',
              supportFiles: ['cublas64_12.dll', 'cublasLt64_12.dll']
            },
            {
              packageName: 'llama-b12892-bin-win-cuda-12.4-x64',
              tarballUrls: [
                'https://github.com/ggml-org/llama.cpp/releases/download/b12892/llama-b12892-bin-win-cuda-12.4-x64.zip'
              ],
              tarballSha256: 'b749f7ee8904295e23a5e7df6de80b86c4e3d34c47557201232d0625942c6636',
              downloadBytes: 375047463,
              installedBytes: 807860736,
              tarballPrefix: '',
              installSubdir: 'b12892/win32-x64/cuda/backend',
              entryFile: 'ggml-cuda.dll',
              supportFiles: []
            }
          ]
        }
      },
      'linux-x64': {
        packageName: '@cherrystudio/llama-server-linux-x64',
        tarballSha256: '2466bb0f81b477828fbed22eb609f49d524b2c4db49e44e350a345b3983935d7',
        downloadBytes: 32686708,
        installedBytes: 93679918,
        tarballPrefix: 'package/',
        installSubdir: 'b12892/linux-x64',
        entryFile: 'llama-server',
        supportFiles: [
          'LICENSE',
          'libggml-base.so.1',
          'libggml-cpu-alderlake.so',
          'libggml-cpu-cannonlake.so',
          'libggml-cpu-cascadelake.so',
          'libggml-cpu-cooperlake.so',
          'libggml-cpu-haswell.so',
          'libggml-cpu-icelake.so',
          'libggml-cpu-ivybridge.so',
          'libggml-cpu-piledriver.so',
          'libggml-cpu-sandybridge.so',
          'libggml-cpu-sapphirerapids.so',
          'libggml-cpu-skylakex.so',
          'libggml-cpu-sse42.so',
          'libggml-cpu-x64.so',
          'libggml-cpu-zen4.so',
          'libggml-vulkan.so',
          'libggml.so.1',
          'libllama-common.so.1',
          'libllama-server-impl.so',
          'libllama.so.1',
          'libmtmd.so.1'
        ],
        accelerators: {
          cuda: [
            {
              packageName: 'cudart-llama-b12892-bin-ubuntu-cuda-12.8-x64',
              tarballUrls: [
                'https://github.com/ggml-org/llama.cpp/releases/download/b12892/cudart-llama-b12892-bin-ubuntu-cuda-12.8-x64.tar.gz'
              ],
              tarballSha256: 'd9bb3e5e8d922bea40b9782305cef373d2122f90f96e596b354b2eb60ed1ddd9',
              downloadBytes: 594379412,
              installedBytes: 868893264,
              tarballPrefix: 'cudart-llama-b12892-bin-ubuntu-cuda-12.8-x64/',
              installSubdir: 'b12892/linux-x64/cuda/runtime',
              entryFile: 'libcudart.so.12',
              supportFiles: ['libcublas.so.12', 'libcublasLt.so.12']
            },
            {
              packageName: 'llama-b12892-bin-ubuntu-cuda-12.8-x64',
              tarballUrls: [
                'https://github.com/ggml-org/llama.cpp/releases/download/b12892/llama-b12892-bin-ubuntu-cuda-12.8-x64.tar.gz'
              ],
              tarballSha256: '25ed4cfcd924b452050aaf5d8bff315e4a51f3a9ffb435df71164b51bb53f913',
              downloadBytes: 229214299,
              installedBytes: 232038080,
              tarballPrefix: 'llama-b12892/',
              installSubdir: 'b12892/linux-x64/cuda/backend',
              entryFile: 'libggml-cuda.so',
              supportFiles: []
            }
          ]
        }
      }
    },
    provenance: {
      license: { spdx: 'MIT', url: 'https://github.com/ggml-org/llama.cpp/blob/b12892/LICENSE' },
      upstream: { url: 'https://github.com/ggml-org/llama.cpp', revision: '7dca4a8daa01d1c040332dddd2cd236eab494e86' }
    }
  },
  'mlx-node': {
    version: MLX_NODE_VERSION,
    minimumMacOS: '26.2',
    provenance: {
      license: {
        spdx: 'MIT',
        url: `https://github.com/mlx-node/mlx-node/blob/${MLX_NODE_REVISION}/LICENSE`
      },
      upstream: { url: 'https://github.com/mlx-node/mlx-node', revision: MLX_NODE_REVISION }
    },
    platforms: {
      'darwin-arm64': {
        packageName: '@mlx-node/core-darwin-arm64',
        tarballSha256: '40df2c0054cc01c39bb6fa8bb1c0699fdb72f92b8b886435ba65e94903fa3666',
        tarballPrefix: 'package/',
        installSubdir: `mlx-node-${MLX_NODE_VERSION}/darwin/arm64`,
        entryFile: 'mlx-core.darwin-arm64.node',
        supportFiles: ['mlx.metallib', 'paged_attn.metallib']
      }
    }
  },
  /** Native onnxruntime binding, downloaded on demand rather than bundled: the npm
   * package carries every platform's binaries, so shipping it would add hundreds of
   * MB to an installer for users who never touch a local model. `dist/binding.js` is
   * patched (patches/onnxruntime-node@1.25.1.patch) to load the copy fetched here via
   * `CHERRY_ONNXRUNTIME_BINDING_PATH`. `version` must match package.json's pin. */
  'onnxruntime-node': {
    version: '1.25.1',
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
    version: '2.0.3',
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
        packageName: '@cherrystudio/sherpa-onnx-win32-arm64',
        tarballSha256: '1c412d52c35fd2454118c9f87d968656e1cc7890bc53f66ef724c42a41e5a2bb',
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
    version: '3.22.1',
    // Every prebuilt binary is linked with LC_BUILD_VERSION minos 14.0.
    minimumMacOS: '14.0',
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
      'win32-x64': {
        packageName: '@node-llama-cpp/win-x64',
        tarballSha256: '5bfd40b2088b5df8a2954a44480e257fde580d3f5fe6ea910a1e205bf8ca2715',
        downloadBytes: 10740573,
        tarballPrefix: 'package/bins/win-x64/',
        installSubdir: '3.22.1/win-x64',
        entryFile: 'llama-addon.node',
        supportFiles: [
          'ggml-base.dll',
          'ggml-cpu-alderlake.dll',
          'ggml-cpu-cannonlake.dll',
          'ggml-cpu-cascadelake.dll',
          'ggml-cpu-cooperlake.dll',
          'ggml-cpu-haswell.dll',
          'ggml-cpu-icelake.dll',
          'ggml-cpu-ivybridge.dll',
          'ggml-cpu-piledriver.dll',
          'ggml-cpu-sandybridge.dll',
          'ggml-cpu-sapphirerapids.dll',
          'ggml-cpu-skylakex.dll',
          'ggml-cpu-sse42.dll',
          'ggml-cpu-x64.dll',
          'ggml-cpu-zen4.dll',
          'ggml.v0.5.0.dll',
          'llama-common.dll',
          'llama.v0.5.0.dll',
          '_nlcBuildMetadata.json'
        ],
        accelerators: {
          cuda: [
            {
              packageName: '@node-llama-cpp/win-x64-cuda-ext',
              tarballSha256: '0abda1d4d8be4c421ae3b83fe8443dbdd35757e88d750fb20311b4f6801908ca',
              downloadBytes: 175390760,
              tarballPrefix: 'package/bins/win-x64-cuda/fallback/',
              installSubdir: '3.22.1/win-x64-cuda/fallback',
              entryFile: 'ggml-cuda.dll',
              supportFiles: [],
              installedBytes: 367986688
            },
            {
              packageName: '@node-llama-cpp/win-x64-cuda',
              tarballSha256: '5209bfeb4e1845bc99b70e906797935379ffa65a5ac44a8f6e3b36b9948483af',
              downloadBytes: 138519723,
              tarballPrefix: 'package/bins/win-x64-cuda/',
              installSubdir: '3.22.1/win-x64-cuda',
              entryFile: 'llama-addon.node',
              supportFiles: [
                'ggml-base.dll',
                'ggml-cpu-alderlake.dll',
                'ggml-cpu-cannonlake.dll',
                'ggml-cpu-cascadelake.dll',
                'ggml-cpu-haswell.dll',
                'ggml-cpu-icelake.dll',
                'ggml-cpu-sandybridge.dll',
                'ggml-cpu-skylakex.dll',
                'ggml-cpu-sse42.dll',
                'ggml-cpu-x64.dll',
                'ggml-cuda.dll',
                'ggml.cuda.v0.5.0.dll',
                'llama-common.dll',
                'llama.cuda.v0.5.0.dll',
                '_nlcBuildMetadata.json'
              ],
              installedBytes: 171566302
            }
          ],
          vulkan: [
            {
              packageName: '@node-llama-cpp/win-x64-vulkan',
              tarballSha256: '34e1b9786326f28d7685791fd7df50e9ef1eebe659136d35daeaebb3f38e3d8e',
              downloadBytes: 24064957,
              tarballPrefix: 'package/bins/win-x64-vulkan/',
              installSubdir: '3.22.1/win-x64-vulkan',
              entryFile: 'llama-addon.node',
              supportFiles: [
                'ggml-base.dll',
                'ggml-cpu-alderlake.dll',
                'ggml-cpu-cannonlake.dll',
                'ggml-cpu-cascadelake.dll',
                'ggml-cpu-cooperlake.dll',
                'ggml-cpu-haswell.dll',
                'ggml-cpu-icelake.dll',
                'ggml-cpu-ivybridge.dll',
                'ggml-cpu-piledriver.dll',
                'ggml-cpu-sandybridge.dll',
                'ggml-cpu-sapphirerapids.dll',
                'ggml-cpu-skylakex.dll',
                'ggml-cpu-sse42.dll',
                'ggml-cpu-x64.dll',
                'ggml-cpu-zen4.dll',
                'ggml-vulkan.dll',
                'ggml.vulkan.v0.5.0.dll',
                'llama-common.dll',
                'llama.vulkan.v0.5.0.dll',
                '_nlcBuildMetadata.json'
              ],
              installedBytes: 73621216
            }
          ]
        },
        installedBytes: 30067933
      },
      'linux-x64': {
        packageName: '@node-llama-cpp/linux-x64',
        tarballSha256: '0d953e1503d5ab4608d8ed5b739132308c81ac05ffeb760d2a7f30e08a9f90e0',
        downloadBytes: 10824547,
        tarballPrefix: 'package/bins/linux-x64/',
        installSubdir: '3.22.1/linux-x64',
        entryFile: 'llama-addon.node',
        supportFiles: [
          '_nlcBuildMetadata.json',
          'libggml-base.so',
          'libggml-cpu-alderlake.so',
          'libggml-cpu-cannonlake.so',
          'libggml-cpu-cascadelake.so',
          'libggml-cpu-cooperlake.so',
          'libggml-cpu-haswell.so',
          'libggml-cpu-icelake.so',
          'libggml-cpu-ivybridge.so',
          'libggml-cpu-piledriver.so',
          'libggml-cpu-sandybridge.so',
          'libggml-cpu-sapphirerapids.so',
          'libggml-cpu-skylakex.so',
          'libggml-cpu-sse42.so',
          'libggml-cpu-x64.so',
          'libggml-cpu-zen4.so',
          'libggml.v0.5.0.so',
          'libllama-common.so',
          'libllama.v0.5.0.so'
        ],
        accelerators: {
          cuda: [
            {
              packageName: '@node-llama-cpp/linux-x64-cuda-ext',
              tarballSha256: '1c4817215f51d0ebea37ea684a409a418e62cfb19fcbb5b6e0300e50c6ee9bee',
              downloadBytes: 176664119,
              tarballPrefix: 'package/bins/linux-x64-cuda/fallback/',
              installSubdir: '3.22.1/linux-x64-cuda/fallback',
              entryFile: 'libggml-cuda.so',
              supportFiles: [],
              installedBytes: 374450984
            },
            {
              packageName: '@node-llama-cpp/linux-x64-cuda',
              tarballSha256: 'd6cd3ff39a43b024816952e0bc6452d6711608d26256ff6eb0fe8cf7ff55bb2c',
              downloadBytes: 142898030,
              tarballPrefix: 'package/bins/linux-x64-cuda/',
              installSubdir: '3.22.1/linux-x64-cuda',
              entryFile: 'llama-addon.node',
              supportFiles: [
                '_nlcBuildMetadata.json',
                'libggml-base.so',
                'libggml-cpu-alderlake.so',
                'libggml-cpu-cannonlake.so',
                'libggml-cpu-cascadelake.so',
                'libggml-cpu-cooperlake.so',
                'libggml-cpu-haswell.so',
                'libggml-cpu-icelake.so',
                'libggml-cpu-ivybridge.so',
                'libggml-cpu-piledriver.so',
                'libggml-cpu-sandybridge.so',
                'libggml-cpu-sapphirerapids.so',
                'libggml-cpu-skylakex.so',
                'libggml-cpu-sse42.so',
                'libggml-cpu-x64.so',
                'libggml-cpu-zen4.so',
                'libggml-cuda.so',
                'libggml.cuda.v0.5.0.so',
                'libllama-common.so',
                'libllama.cuda.v0.5.0.so'
              ],
              installedBytes: 189349426
            }
          ],
          vulkan: [
            {
              packageName: '@node-llama-cpp/linux-x64-vulkan',
              tarballSha256: 'e10577190fc4bd1649d3b655588e5c7a85fc6b6dbf7136fee596cbe9e25521e7',
              downloadBytes: 24311427,
              tarballPrefix: 'package/bins/linux-x64-vulkan/',
              installSubdir: '3.22.1/linux-x64-vulkan',
              entryFile: 'llama-addon.node',
              supportFiles: [
                '_nlcBuildMetadata.json',
                'libggml-base.so',
                'libggml-cpu-alderlake.so',
                'libggml-cpu-cannonlake.so',
                'libggml-cpu-cascadelake.so',
                'libggml-cpu-cooperlake.so',
                'libggml-cpu-haswell.so',
                'libggml-cpu-icelake.so',
                'libggml-cpu-ivybridge.so',
                'libggml-cpu-piledriver.so',
                'libggml-cpu-sandybridge.so',
                'libggml-cpu-sapphirerapids.so',
                'libggml-cpu-skylakex.so',
                'libggml-cpu-sse42.so',
                'libggml-cpu-x64.so',
                'libggml-cpu-zen4.so',
                'libggml-vulkan.so',
                'libggml.vulkan.v0.5.0.so',
                'libllama-common.so',
                'libllama.vulkan.v0.5.0.so'
              ],
              installedBytes: 73747532
            }
          ]
        },
        installedBytes: 30356153
      },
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
} as const
