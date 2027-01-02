import kokoroRelease from './kokoro-v1.1.json'
import qwen3AsrRelease from './qwen3AsrRelease.json'
import qwen3TtsRelease from './qwen3TtsRelease.json'
import type { ModelTask } from './schemas/enums'

export type DownloadUrls = readonly string[] | { china: string; global: string }
export type ModelSourceId = 'huggingface' | 'hf-mirror' | 'modelscope'

export interface BundleFileSource {
  source: ModelSourceId
  repo: string
  revision: string
  remoteFile: string
}

export interface ModelProvenance {
  license: { spdx: string; url: string }
  upstream: { url: string; revision: string }
  conversion?: { url: string; revision: string; license: { spdx: string; url: string } }
}

/** A file's bytes are transformed before they land on disk. */
export type BundleFileDerivation = 'paddle_dict_from_inference_yml'

/**
 * One file of a bundle. `sha256` covers the bytes as *fetched*; when a
 * {@link derivation} rewrites them, what lands at {@link relPath} is the derived
 * output, so {@link minBytes} — the disk-scan floor — describes that instead.
 */
interface BundleFileBase {
  /** Stable name for addressing one file of a bundle (`detection`, `dictionary`, …). */
  key: string
  /** Where it lands, relative to the bundle's install dir. May nest (`onnx/model.onnx`). */
  relPath: string
  /** sha256 of the fetched bytes, verified while streaming. Mandatory: it is the only
   * thing standing between a truncated response / LFS pointer / captive-portal page and
   * the model dir, and it is what lets a bad mirror fall through to the next one. */
  sha256: string
  /** Disk-scan floor for the installed file — enough to catch a truncated leftover from
   * a pre-checksum install without forcing a re-download when upstream bumps a revision. */
  minBytes: number
  /** Share of the bundle's progress bar (≈ file MB). */
  weight: number
  derivation?: BundleFileDerivation
}

export type BundleFile = BundleFileBase &
  (
    | { repo: string; remoteFile: string; sizeBytes?: number; sources?: never; urls?: never }
    | { urls: DownloadUrls; sizeBytes: number; repo?: never; remoteFile?: never; sources?: never }
    | {
        urls?: never
        sources: readonly [BundleFileSource, ...BundleFileSource[]]
        /** Exact byte length of the pinned object. Complements sha256 for provenance audits. */
        sizeBytes: number
        repo?: never
        remoteFile?: never
      }
  )

interface ModelAsset {
  id: string
  task: Exclude<ModelTask, 'llm'>
  display: {
    name?: string
    nameKey?: string
    sampleRate?: number
    format: string
    quant?: string
    repository?: string
    revision?: string
    modelScope?: { repo: string; revision: string }
    logo?: string
  }
  provenance?: ModelProvenance
  files: BundleFile[]
}
const mlxModelReleaseUrl = `https://github.com/${qwen3TtsRelease.model.repository}/releases/download/${qwen3TtsRelease.model.tag}`
const mlxModelMirrorUrl = `https://www.modelscope.cn/models/${qwen3TtsRelease.model.modelscope.repo}/resolve/${qwen3TtsRelease.model.modelscope.revision}`

/** Catalog order in `kokoro-v1.1.json` is not install order: the files are listed
 * alphabetically and `model.onnx` sorts before the files that must land after it. Install
 * order is stated here, not inferred from the JSON, so an interrupted download leaves the
 * bundle visibly incomplete instead of complete-looking and unloadable. */
const KOKORO_ORDER = [
  'lexicon-us-en.txt',
  'lexicon-zh.txt',
  'date-zh.fst',
  'number-zh.fst',
  'phone-zh.fst',
  'tokens.txt',
  // eSpeak data: the Chinese additions first, then the English voice data, then the base tables.
  'espeak-ng-data/cmn_dict',
  'espeak-ng-data/lang/sit/cmn',
  'espeak-ng-data/lang/gmw/en',
  'espeak-ng-data/lang/gmw/en-US',
  'espeak-ng-data/phondata',
  'espeak-ng-data/phondata-manifest',
  'espeak-ng-data/phonindex',
  'espeak-ng-data/phontab',
  'espeak-ng-data/intonations',
  'espeak-ng-data/en_dict',
  'model.onnx',
  'voices.bin',
  'LICENSE' // last: not required for model loading, but part of the bundle
]

/** Position in {@link KOKORO_ORDER}; an unlisted path is a catalog mistake, not a rank. */
const kokoroRank = (relPath: string) => {
  const rank = KOKORO_ORDER.indexOf(relPath)
  if (rank < 0) throw new Error(`Kokoro bundle file ${relPath} has no install position`)
  return rank
}

export const bundledModelAssets = {
  'kokoro-multi-lang-v1.1': {
    id: 'kokoro-multi-lang-v1.1',
    display: { nameKey: 'settings.voice.model.kokoro_tts', format: 'onnx' },
    task: 'tts',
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
    files: [...kokoroRelease.files]
      .sort((left, right) => kokoroRank(left.relPath) - kokoroRank(right.relPath))
      .map((file) => ({
        key: file.relPath,
        relPath: file.relPath,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
        minBytes: file.sizeBytes,
        weight: Math.max(0.01, file.sizeBytes / 1_000_000),
        sources: [
          {
            source: 'huggingface',
            repo: kokoroRelease.repo,
            revision: kokoroRelease.revision,
            remoteFile: file.relPath
          },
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
    display: {
      nameKey: 'settings.voice.model.qwen3_asr',
      sampleRate: 16_000,
      format: 'safetensors',
      quant: '8-bit',
      repository: qwen3AsrRelease.upstream,
      revision: qwen3AsrRelease.modelRevision,
      modelScope: qwen3AsrRelease.modelscope
    },
    task: 'asr',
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
    display: {
      nameKey: 'settings.voice.model.qwen3_tts',
      format: 'safetensors',
      quant: '8-bit',
      repository: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
      revision: qwen3TtsRelease.modelRevision,
      modelScope: qwen3TtsRelease.model.modelscope
    },
    task: 'tts',
    provenance: {
      license: { spdx: 'Apache-2.0', url: 'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice' },
      upstream: {
        url: 'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
        revision: qwen3TtsRelease.modelRevision
      },
      conversion: {
        url: 'https://github.com/mlx-node/mlx-node',
        revision: qwen3TtsRelease.sourceRevision,
        license: { spdx: 'Apache-2.0', url: 'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice' }
      }
    },
    files: qwen3TtsRelease.model.files.map((file) => ({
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
    display: { name: 'Qwen3 Embedding 0.6B', format: 'onnx', quant: 'Q8' },
    task: 'embedding',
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
    display: { name: 'PP-OCRv6 medium', format: 'onnx', logo: 'paddleocr' },
    task: 'ocr',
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
    display: {
      nameKey: 'settings.voice.model.funasr',
      sampleRate: 16_000,
      format: 'onnx',
      quant: 'INT8',
      logo: 'modelscope'
    },
    task: 'asr',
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
  /** Local ONNX INT8 token-classification model for optional privacy redaction (L3 NER). */
  'astrlink-guard-int8': {
    id: 'astrlink-guard-int8',
    display: { name: 'AstrLink Guard', format: 'onnx', quant: 'INT8' },
    task: 'redaction',
    provenance: {
      license: {
        spdx: 'Apache-2.0',
        url: 'https://huggingface.co/QuantumNous/astrlink-guard/blob/7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4/LICENSE'
      },
      upstream: {
        url: 'https://huggingface.co/QuantumNous/astrlink-guard/tree/7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
        revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4'
      }
    },
    files: [
      {
        key: 'model',
        relPath: 'model_int8.onnx',
        sha256: '0a070d3113615e33ba3b84d6bd486f663a377c04c4b056e7381732179f51832a',
        sizeBytes: 330_781,
        minBytes: 100_000,
        weight: 0.33,
        sources: [
          {
            source: 'huggingface',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/model_int8.onnx'
          },
          {
            source: 'hf-mirror',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/model_int8.onnx'
          }
        ]
      },
      {
        key: 'weights',
        relPath: 'model_int8.onnx_data',
        sha256: '0ba34216ceead01e0ae2dfd8e46d52b67e7aee80b04f722d9b758613a91c0067',
        sizeBytes: 37_124_608,
        minBytes: 10_000_000,
        weight: 37.1,
        sources: [
          {
            source: 'huggingface',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/model_int8.onnx_data'
          },
          {
            source: 'hf-mirror',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/model_int8.onnx_data'
          }
        ]
      },
      {
        key: 'tokenizer',
        relPath: 'tokenizer.json',
        sha256: '0cf3b235ef125658015a6c8026a5fe6f28088bf825101a990ec18a10200feef4',
        sizeBytes: 1_502_881,
        minBytes: 500_000,
        weight: 1.5,
        sources: [
          {
            source: 'huggingface',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/tokenizer.json'
          },
          {
            source: 'hf-mirror',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/tokenizer.json'
          }
        ]
      },
      {
        key: 'tokenizerConfig',
        relPath: 'tokenizer_config.json',
        sha256: '3a7cf4d70bb7c0376f18cc6ad23c143853de5b4478084c414d5dbbd35ea5c589',
        sizeBytes: 205,
        minBytes: 50,
        weight: 0.01,
        sources: [
          {
            source: 'huggingface',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/tokenizer_config.json'
          },
          {
            source: 'hf-mirror',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/tokenizer_config.json'
          }
        ]
      },
      {
        key: 'config',
        relPath: 'config.json',
        sha256: '2c20003590d642e273c03c4c7c82d9849fa75f64bf29a71ec0a0c9a20ba4a150',
        sizeBytes: 1_804,
        minBytes: 500,
        weight: 0.01,
        sources: [
          {
            source: 'huggingface',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/config.json'
          },
          {
            source: 'hf-mirror',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/config.json'
          }
        ]
      },
      {
        key: 'labels',
        relPath: 'labels.json',
        sha256: '1a81b6cdcedbc8481b956109df303a84fbbef84cc2229bf3a26c80237dc1f120',
        sizeBytes: 768,
        minBytes: 100,
        weight: 0.01,
        sources: [
          {
            source: 'huggingface',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/labels.json'
          },
          {
            source: 'hf-mirror',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/labels.json'
          }
        ]
      },
      {
        key: 'labelMapping',
        relPath: 'label_mapping.json',
        sha256: '880cf75052409cd63f6cb234086a3f77f2bc0523197ee417331555fd0609c191',
        sizeBytes: 254,
        minBytes: 50,
        weight: 0.01,
        sources: [
          {
            source: 'huggingface',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/label_mapping.json'
          },
          {
            source: 'hf-mirror',
            repo: 'QuantumNous/astrlink-guard',
            revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4',
            remoteFile: 'int8/label_mapping.json'
          }
        ]
      }
    ]
  }
} satisfies Record<string, ModelAsset>
