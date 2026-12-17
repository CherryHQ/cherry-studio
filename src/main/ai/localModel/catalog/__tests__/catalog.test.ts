import { readFileSync } from 'node:fs'

import { describe, expect, it, vi } from 'vitest'

import { FUNASR_SUPPORTED_PLATFORM_KEYS } from '@shared/ai/localVoice'
import { LOCAL_LLM_MODELS } from '@shared/data/presets/localLlm'
import {
  DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY,
  LOCAL_MODEL_BUNDLE_IDS,
  LOCAL_MODEL_CAPABILITIES
} from '@shared/data/presets/localModel'

import { isArtifactSupported } from '../../acquisition/tarballArtifact'
import {
  ALL_MODEL_BUNDLE_IDS,
  getModelBundle,
  bundleDtype,
  bundleFile,
  defaultBundleForCapability,
  LOCAL_MODEL_BUNDLES,
  SHARED_ARTIFACTS
} from '../catalog'

const bundles = ALL_MODEL_BUNDLE_IDS.map(getModelBundle)
const artifacts = Object.values(SHARED_ARTIFACTS)

/**
 * Guards on the catalog itself — the checks that catch a model added by hand with a
 * field missed. Everything downstream (download, verification, scanning, removal) reads
 * these entries, so a typo here fails at download time on a user's machine instead.
 */
describe('local model catalog', () => {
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
    for (const id of bundle.requires) {
      expect(SHARED_ARTIFACTS[id], `${bundle.id} requires unknown artifact ${id}`).toBeDefined()
    }
  })

  it.each(LOCAL_MODEL_CAPABILITIES)('capability %s has a default among its available bundles', (capability) => {
    const matching = bundles.filter((bundle) => bundle.capability === capability)

    expect(matching.map((bundle) => bundle.id)).toContain(defaultBundleForCapability(capability).id)
  })

  it('agrees with the vocabulary the renderer addresses it by', () => {
    // The renderer cannot import the catalog, so `@shared` declares the ids and the
    // capability→bundle mapping separately. A bundle renamed on one side only would
    // leave every card and download entry pointing at a model that does not exist.
    expect([...LOCAL_MODEL_BUNDLE_IDS].sort()).toEqual(bundles.map((bundle) => bundle.id).sort())
    for (const [capability, id] of Object.entries(DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY)) {
      expect(defaultBundleForCapability(capability as (typeof LOCAL_MODEL_CAPABILITIES)[number]).id).toBe(id)
    }
  })

  it.each(artifacts)('$id ships a complete file set for each platform it supports', (artifact) => {
    for (const [platform, files] of Object.entries(artifact.platforms)) {
      expect(files.packageName, `${artifact.id}/${platform} has no npm package`).toBeTruthy()
      expect(files.entryFile, `${artifact.id}/${platform} has no entry file`).toBeTruthy()
      expect(files.installSubdir, `${artifact.id}/${platform} has no install subdir`).toBeTruthy()
      // The entry file is installed separately from the support files; listing it twice
      // would make the install rename it after it has already been moved.
      expect(files.supportFiles).not.toContain(files.entryFile)
      // Flattening relies on the prefix ending at a directory boundary.
      expect(files.tarballPrefix).toMatch(/^(?:.*\/)?$/)
      expect(files.tarballSha256, `${artifact.id}/${platform} has no tarball digest`).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it.each(artifacts)('$id installs each platform into its own directory', (artifact) => {
    const subdirs = Object.values(artifact.platforms).map((files) => files.installSubdir)
    expect(new Set(subdirs).size).toBe(subdirs.length)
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

  it('derives the FunASR platform contract from the sherpa artifact matrix', () => {
    const sherpa = SHARED_ARTIFACTS['sherpa-onnx']

    expect(sherpa.provenance).toMatchObject({
      license: { spdx: 'Apache-2.0' },
      upstream: { revision: '38016c6e0622e90bf417c35e8b47e0eb805af417' }
    })
    expect(Object.keys(sherpa.platforms).sort()).toEqual([...FUNASR_SUPPORTED_PLATFORM_KEYS].sort())
    for (const files of Object.values(sherpa.platforms)) {
      expect(files.installSubdir).toMatch(new RegExp(`^${sherpa.version.replaceAll('.', '\\.')}/`))
    }
    expect(sherpa.platforms['win32-arm64']).toMatchObject({
      packageName: '@cherrystudio/sherpa-onnx-win32-arm64',
      tarballPrefix: 'package/',
      entryFile: 'sherpa-onnx.node',
      supportFiles: expect.arrayContaining([
        'onnxruntime_providers_shared.dll',
        'onnxruntime.dll',
        'sherpa-onnx-c-api.dll',
        'sherpa-onnx-cxx-api.dll'
      ])
    })
    expect('tarballUrls' in sherpa.platforms['win32-arm64']).toBe(false)
    expect(sherpa.platforms['win32-x64']).toMatchObject({
      packageName: 'sherpa-onnx-win-x64',
      entryFile: 'sherpa-onnx.node',
      supportFiles: ['onnxruntime_providers_shared.dll', 'onnxruntime.dll', 'sherpa-onnx-c-api.dll']
    })
  })

  it('downloads node-llama-cpp binaries built for the JS loader the app ships', () => {
    const appPackage = JSON.parse(readFileSync(new URL('../../../../../../package.json', import.meta.url), 'utf8'))

    expect(SHARED_ARTIFACTS['node-llama-cpp'].version).toBe(appPackage.dependencies['node-llama-cpp'])
  })

  it('installs node-llama-cpp binaries under the folder name its loader looks up', () => {
    const platforms = SHARED_ARTIFACTS['node-llama-cpp'].platforms
    expect(Object.keys(platforms).sort()).toEqual(['darwin-arm64', 'linux-x64', 'win32-x64'])
    for (const files of Object.values(platforms)) {
      const packageFolder = files.tarballPrefix.split('/').filter(Boolean).pop()
      expect(files.installSubdir.split('/').pop()).toBe(packageFolder)
      expect(files.entryFile).toBe('llama-addon.node')
      expect(files.supportFiles).toContain('_nlcBuildMetadata.json')
    }
  })

  it('does not offer the node-llama-cpp runtime on a macOS release its binaries cannot load', () => {
    const onMac = (version: string) =>
      vi.stubGlobal('process', { ...process, platform: 'darwin', arch: 'arm64', getSystemVersion: () => version })

    onMac('13.6.1')
    expect(isArtifactSupported(SHARED_ARTIFACTS['node-llama-cpp'])).toBe(false)
    onMac('14.0')
    expect(isArtifactSupported(SHARED_ARTIFACTS['node-llama-cpp'])).toBe(true)
    vi.unstubAllGlobals()
  })

  it('gives every chat model the runtime and weights the llm process loads', () => {
    const chatBundles = bundles.filter((bundle) => bundle.capability === 'llm')

    expect(chatBundles.length).toBeGreaterThan(0)
    for (const bundle of chatBundles) {
      const multimodal = bundle.files.some((file) => file.key === 'projector')
      expect(bundle.requires).toEqual(multimodal ? ['llama-server', 'ffmpeg'] : ['node-llama-cpp'])
      const defaultContextSize = bundle.runtime?.chat?.maxContextSize ?? 0
      expect(defaultContextSize).toBeGreaterThan(0)
      const model = LOCAL_LLM_MODELS.find((entry) => entry.bundleId === bundle.id)
      expect(model?.inputModalities.some((modality) => modality === 'image')).toBe(multimodal)
      expect(model?.contextWindow).toBeGreaterThanOrEqual(defaultContextSize)
      expect(bundleFile(bundle, 'weights').relPath).toMatch(/\.gguf$/)
    }
  })

  it('loads split GGUF weights through the first shard and installs both shards', () => {
    const bundle = getModelBundle('qwen3.8-flash-next-iq4_nl')
    expect(bundleFile(bundle, 'weights').relPath).toMatch(/-00001-of-00002\.gguf$/)
    expect(bundleFile(bundle, 'weights-2').relPath).toMatch(/-00002-of-00002\.gguf$/)
  })

  it('throws on an unknown file key rather than yielding an undefined path', () => {
    expect(() => bundleFile(defaultBundleForCapability('ocr'), 'nope')).toThrow(/no file with key/)
  })

  it('throws on Object.prototype property names like constructor instead of returning inherited values', () => {
    expect(() => getModelBundle('constructor')).toThrow(/Unknown local model bundle: constructor/)
  })

  it('throws when asked for a dtype the bundle does not declare', () => {
    // OCR runs through ppu-paddle-ocr, which has no transformers.js dtype; asking for one
    // means a caller confused the two runtimes.
    expect(() => bundleDtype(defaultBundleForCapability('ocr'))).toThrow(/declares no runtime dtype/)
    expect(bundleDtype(defaultBundleForCapability('embedding'))).toBe('q8')
  })
})
