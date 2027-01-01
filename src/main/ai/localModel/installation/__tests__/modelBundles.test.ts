import { describe, expect, it } from 'vitest'

import { MODEL_TASK, objectValues } from '@cherrystudio/provider-registry'
import { DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK } from '@shared/data/presets/localModel'

import { SHARED_ARTIFACTS } from '../../acquisition/runtimeArtifacts'
import { requiredArtifacts } from '../../runtime/modelRuntime'
import { getBuiltinBundle, bundleFile, LOCAL_MODEL_BUNDLES, type ModelBundle } from '../modelBundles'
import { chatCandidates } from '../modelResolution'
const defaultBundleForTask = (task: ModelBundle['task']) =>
  bundles.find((bundle) => bundle.id === DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK[task])!
const bundles: ModelBundle[] = [
  ...Object.values(LOCAL_MODEL_BUNDLES),
  ...[...chatCandidates().values()].map((record) => record.bundle)
]
describe('model bundles', () => {
  it.each([
    ['funasr-nano-int8', 'sherpa-onnx'],
    ['qwen3-asr-1.7b-8bit', 'mlx-node'],
    ['x-asr-zh-en-960ms-int8', 'sherpa-onnx'],
    ['hy-mt3-1.8b-q4_k_m', 'llama-server'],
    ['kokoro-multi-lang-v1.1', 'sherpa-onnx'],
    ['qwen3-tts-0.6b-customvoice-8bit', 'mlx-node'],
    ['pp-ocrv6-medium', 'onnxruntime-node'],
    ['qwen3-embedding-0.6b', 'onnxruntime-node'],
    ['astrlink-guard-int8', 'onnxruntime-node']
  ] as const)('selects the native archive for %s from its engine', (id, archive) => {
    expect(requiredArtifacts(LOCAL_MODEL_BUNDLES[id].runtime)).toEqual([archive])
  })

  it('keeps text-only server models independent of the video toolchain', () => {
    expect(requiredArtifacts(chatCandidates().get('minicpm5-15b-a2.5b-q4_k_m')!.bundle.runtime)).toEqual([
      'llama-server'
    ])
  })
  it('drops withdrawn candidates while keeping bundled presets available', () => {
    const next = chatCandidates({ version: 'next', models: [], officialProfiles: [] })
    expect(next.has('minicpm5-15b-a2.5b-q4_k_m')).toBe(false)
    expect(next.has('qwen3.5-4b-q4_k_m')).toBe(true)
  })
  it.each(bundles)('$id declares a verifiable checksum for every file', (bundle) => {
    for (const file of bundle.files) {
      // A file without a real digest would download unverified — the one thing the
      // acquisition layer must never allow.
      expect(file.sha256, `${bundle.id}/${file.key} has no sha256`).toMatch(/^[0-9a-f]{64}$/)
      expect(file.minBytes, `${bundle.id}/${file.key} has no size floor`).toBeGreaterThan(0)
    }
  })

  it.each(bundles)('$id addresses each file by a unique key and path', (bundle) => {
    const keys = bundle.files.map((file) => file.key)
    const paths = bundle.files.map((file) => file.relPath)

    // Duplicates come from copy-pasting an entry: two files would fight over one path,
    // and `bundleFile` would silently resolve only the first of a duplicated key.
    expect(new Set(keys).size).toBe(keys.length)
    expect(new Set(paths).size).toBe(paths.length)
  })

  it.each(bundles)('$id requires only artifacts that exist', (bundle) => {
    for (const id of requiredArtifacts(bundle.runtime)) {
      expect(SHARED_ARTIFACTS[id], `${bundle.id} requires unknown artifact ${id}`).toBeDefined()
    }
  })

  it.each(objectValues(MODEL_TASK))('task %s has a default among its available bundles', (task) => {
    const matching = bundles.filter((bundle) => bundle.task === task)

    expect(matching.map((bundle) => bundle.id)).toContain(defaultBundleForTask(task).id)
  })

  it('pins official immutable FunASR provenance and every downloaded file', () => {
    const bundle = LOCAL_MODEL_BUNDLES['funasr-nano-int8']

    expect(bundle.provenance).toMatchObject({
      license: {
        spdx: 'Apache-2.0',
        url: 'https://huggingface.co/FunAudioLLM/Fun-ASR-Nano-2512/blob/272c57b82523ada6fd87095e955f8e29100979ab/README.md'
      },
      upstream: {
        url: 'https://huggingface.co/FunAudioLLM/Fun-ASR-Nano-2512/tree/272c57b82523ada6fd87095e955f8e29100979ab',
        revision: '272c57b82523ada6fd87095e955f8e29100979ab'
      },
      conversion: {
        revision: 'ce0975f2a7a8ad6441223db59ce6e1362295ddfe',
        license: { spdx: 'Apache-2.0' }
      }
    })
    expect(bundle.files).toHaveLength(7)
    for (const file of bundle.files) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(file.sizeBytes).toBeGreaterThan(0)
      expect(file.minBytes).toBeGreaterThan(0)
      expect(file.sources.length).toBeGreaterThan(0)
      expect(file.sources.some((source) => source.source === 'modelscope')).toBe(true)
      for (const source of file.sources) {
        expect(source.revision).toMatch(/^[0-9a-f]{40}$/)
        expect(source.repo).toBeTruthy()
        expect(source.remoteFile).toBeTruthy()
      }
    }
  })

  it('pins every X-ASR file to a commit and records the official release it was copied from', () => {
    const { files, provenance } = LOCAL_MODEL_BUNDLES['x-asr-zh-en-960ms-int8']

    expect(files.map((file) => file.key)).toEqual(['encoder', 'decoder', 'joiner', 'tokens', 'voiceActivityDetector'])
    for (const file of files) {
      expect(file.sizeBytes).toBe(file.minBytes)
      expect(file.sources?.map((source) => source.source)).toEqual(expect.arrayContaining(['huggingface', 'hf-mirror']))
      for (const source of file.sources ?? []) expect(source.revision).toMatch(/^[0-9a-f]{40}$/)
    }
    expect(provenance).toMatchObject({
      license: { spdx: 'Apache-2.0' },
      conversion: { revision: expect.stringMatching(/^sha256:[0-9a-f]{64}$/), license: { spdx: 'Apache-2.0' } }
    })
  })

  it('pins the speaker model with its card and keeps the names its two other files know each other by', () => {
    const { files, provenance } = LOCAL_MODEL_BUNDLES['nemotron-3-diarization-q4']

    expect(files.map((file) => file.relPath)).toEqual(['model_q4.onnx', 'model_q4.onnx_data', 'README.md'])
    for (const file of files) {
      expect(file.sizeBytes).toBe(file.minBytes)
      expect(file.sources?.map((source) => source.source)).toEqual(['huggingface', 'hf-mirror', 'modelscope'])
      for (const { revision } of file.sources ?? []) expect(revision).toMatch(/^[0-9a-f]{40}$/)
    }
    expect(provenance).toMatchObject({
      license: { spdx: 'OpenMDW-1.1' },
      conversion: { license: { spdx: 'OpenMDW-1.1' } }
    })
  })

  it('pins Hy-MT3 to one commit at every source and keeps it out of the chat models', () => {
    const { files, provenance } = LOCAL_MODEL_BUNDLES['hy-mt3-1.8b-q4_k_m']

    expect(files).toHaveLength(1)
    expect(files[0].sizeBytes).toBe(files[0].minBytes)
    expect(files[0].sources?.map((source) => source.source)).toEqual(['huggingface', 'hf-mirror', 'modelscope'])
    for (const { revision } of files[0].sources ?? []) expect(revision).toMatch(/^[0-9a-f]{40}$/)
    expect(provenance).toMatchObject({
      license: { spdx: 'Apache-2.0' },
      conversion: { license: { spdx: 'Apache-2.0' } }
    })
    expect([...chatCandidates().keys()].filter((id) => id.includes('mt3'))).toEqual([])
  })

  it('includes pinned ModelScope mirrors for Kokoro v1.1 and sizeBytes for embedding and OCR files', () => {
    const kokoroFiles = LOCAL_MODEL_BUNDLES['kokoro-multi-lang-v1.1'].files
    for (const file of kokoroFiles) {
      expect(file.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'modelscope',
            revision: expect.stringMatching(/^[0-9a-f]{40}$/)
          })
        ])
      )
    }

    for (const bundleId of ['qwen3-embedding-0.6b', 'pp-ocrv6-medium'] as const) {
      for (const file of LOCAL_MODEL_BUNDLES[bundleId].files) {
        expect('sizeBytes' in file ? file.sizeBytes : undefined).toBeGreaterThan(0)
      }
    }
  })

  it('includes the Mandarin eSpeak dictionary and language definition in Kokoro installs', () => {
    const files = LOCAL_MODEL_BUNDLES['kokoro-multi-lang-v1.1'].files

    expect(files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relPath: 'espeak-ng-data/cmn_dict',
          sha256: '109aaa7708d3727382acb3ae41d8e2094a7e2bb9f651a81835be22a6f08071fe',
          minBytes: 1566335
        }),
        expect.objectContaining({
          relPath: 'espeak-ng-data/lang/sit/cmn',
          sha256: 'a130a38e3b622735c2401cb37f6719f46995e84a133729185cef9a543ec0b072',
          minBytes: 686
        })
      ])
    )
  })

  it('gives every chat model the runtime and weights the llm process loads', () => {
    const chatBundles = bundles.filter((bundle) => bundle.task === 'llm')

    expect(chatBundles.length).toBeGreaterThan(0)
    for (const bundle of chatBundles) {
      if (bundle.release.format === 'safetensors') {
        expect(requiredArtifacts(bundle.runtime)).toEqual(['mlx-node'])
        expect(bundleFile(bundle, 'weights').relPath).toBe('model.safetensors')
        expect(bundle.runtime.projector).toBeUndefined()
        expect(chatCandidates().get(bundle.id)?.llmModel.inputModalities).toContain('image')
        continue
      }
      const multimodal = bundle.files.some((file) => file.key === 'projector')
      expect(requiredArtifacts(bundle.runtime)).toEqual(
        // Engine models ship their runtime archive as a bundle file instead of a shared artifact.
        'runtime' in bundle.release ? [] : multimodal ? ['llama-server', 'ffmpeg'] : [bundle.release.engine]
      )
      if ('runtime' in bundle.release) {
        expect(bundleFile(bundle, 'runtime').sha256).toBe(bundle.release.runtime.sha256)
      }
      const defaultContextSize = bundle.runtime.config.maxContextSize
      expect(defaultContextSize).toBeGreaterThan(0)
      const model = chatCandidates().get(bundle.id)?.llmModel
      expect(model?.inputModalities.some((modality) => modality === 'image')).toBe(multimodal)
      expect(model?.contextWindow).toBeGreaterThanOrEqual(defaultContextSize)
      expect(bundleFile(bundle, 'weights').relPath).toMatch(/\.gguf$/)
    }
  })

  it('loads split GGUF weights through the first shard and installs both shards', () => {
    const bundle = chatCandidates().get('qwen3.8-flash-next-iq4_nl')!.bundle
    expect(bundleFile(bundle, 'weights').relPath).toMatch(/-00001-of-00002\.gguf$/)
    expect(bundleFile(bundle, 'weights-2').relPath).toMatch(/-00002-of-00002\.gguf$/)
  })

  it('throws on an unknown file key rather than yielding an undefined path', () => {
    expect(() => bundleFile(defaultBundleForTask('ocr'), 'nope')).toThrow(/no file with key/)
  })

  it('throws on Object.prototype property names like constructor instead of returning inherited values', () => {
    expect(() => getBuiltinBundle('constructor')).toThrow(/Unknown local model bundle: constructor/)
  })

  it('pins official immutable AstrLink Guard provenance and all 7 INT8 files', () => {
    const bundle = LOCAL_MODEL_BUNDLES['astrlink-guard-int8']

    expect(bundle.provenance).toMatchObject({
      license: {
        spdx: 'Apache-2.0',
        url: 'https://huggingface.co/QuantumNous/astrlink-guard/blob/7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4/LICENSE'
      },
      upstream: {
        revision: '7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4'
      }
    })
    expect(bundle.files).toHaveLength(7)
    for (const file of bundle.files) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(file.sizeBytes).toBeGreaterThan(0)
      expect(file.minBytes).toBeGreaterThan(0)
      expect(file.sources.length).toBeGreaterThan(0)
      for (const source of file.sources) {
        expect(source.revision).toBe('7216b6a3b897ef903d4b1ba367ae6fb95b0fa5e4')
        expect(source.repo).toBe('QuantumNous/astrlink-guard')
      }
    }
  })

  it('uses the quantization of the bundled embedding weights', () => {
    expect(LOCAL_MODEL_BUNDLES['qwen3-embedding-0.6b'].runtime.dtype).toBe('q8')
  })
})
