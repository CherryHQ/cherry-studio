import { describe, expect, it } from 'vitest'

import { FUNASR_SUPPORTED_PLATFORM_KEYS } from '@shared/ai/localVoice'
import {
  DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY,
  LOCAL_MODEL_BUNDLE_IDS,
  LOCAL_MODEL_CAPABILITIES,
  LOCAL_OCR_MODEL_BUNDLE_IDS
} from '@shared/data/presets/localModel'

import { bundleDtype, bundleFile, defaultBundleForCapability, LOCAL_MODEL_BUNDLES, SHARED_ARTIFACTS } from '../catalog'

const bundles = Object.values(LOCAL_MODEL_BUNDLES)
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

  it('pins the Cyrillic OCR files to their published sources and isolates their install root', () => {
    const id = 'pp-ocrv6-medium-cyrillic'
    const bundle = LOCAL_MODEL_BUNDLES[id]
    const upstream = 'metrika-labs/PP-OCRv6_medium_rec_cyrillic'
    const conversion = 'metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx'
    const revision = '56787d99816ae8a26017a04a3daf359a74900c3f'
    const detectorRepo = 'PaddlePaddle/PP-OCRv6_medium_det_onnx'
    const detectorRevisions = {
      huggingface: '61323801669c338b7891481ec7bac61ce31b576a',
      'hf-mirror': '61323801669c338b7891481ec7bac61ce31b576a',
      modelscope: '8cb026ecab7a28b7f7e479dccd7f93ebe3ff47c1'
    }
    const license = { spdx: 'Apache-2.0', url: `https://huggingface.co/${conversion}/blob/${revision}/LICENSE` }

    expect(bundle.provenance).toEqual({
      license,
      upstream: { url: `https://huggingface.co/${upstream}`, revision: 'd27719aed650c3d091682742d243632c363d9a5c' },
      conversion: { url: `https://huggingface.co/${conversion}`, revision, license }
    })
    expect(bundles.filter((other) => other.installDirKey === bundle.installDirKey).map((other) => other.id)).toEqual([
      id
    ])
    expect([...LOCAL_OCR_MODEL_BUNDLE_IDS].sort()).toEqual(
      bundles
        .filter(({ capability }) => capability === 'ocr')
        .map(({ id }) => id)
        .sort()
    )
    expect(bundleFile(bundle, 'dictionary').minBytes).toBeLessThanOrEqual(2_782)

    for (const file of bundle.files) {
      expect(file.sizeBytes).toBeGreaterThan(0)
      expect(file.sources).toBeDefined()
      for (const source of file.sources ?? []) {
        expect(source.revision).toMatch(/^[0-9a-f]{40}$/)
        expect(source.repo).toBe(file.key === 'detection' ? detectorRepo : conversion)
        expect(source.revision).toBe(file.key === 'detection' ? detectorRevisions[source.source] : revision)
      }
    }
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
      expect(files.tarballPrefix.endsWith('/')).toBe(true)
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
      for (const source of file.sources) {
        expect(source.revision).toMatch(/^[0-9a-f]{40}$/)
        expect(source.repo).toBeTruthy()
        expect(source.remoteFile).toBeTruthy()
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
      tarballUrls: [
        expect.stringMatching(/^https:\/\/github\.com\/CherryHQ\/sherpa-onnx\/releases\/download\/sherpa-runtime-v/)
      ],
      tarballPrefix: 'runtime/',
      entryFile: 'sherpa-onnx.node',
      supportFiles: expect.arrayContaining([
        'onnxruntime_providers_shared.dll',
        'onnxruntime.dll',
        'sherpa-onnx-c-api.dll',
        'sherpa-onnx-cxx-api.dll'
      ])
    })
    expect(sherpa.platforms['win32-x64']).toMatchObject({
      packageName: 'sherpa-onnx-win-x64',
      entryFile: 'sherpa-onnx.node',
      supportFiles: ['onnxruntime_providers_shared.dll', 'onnxruntime.dll', 'sherpa-onnx-c-api.dll']
    })
  })

  it('throws on an unknown file key rather than yielding an undefined path', () => {
    expect(() => bundleFile(defaultBundleForCapability('ocr'), 'nope')).toThrow(/no file with key/)
  })

  it('throws when asked for a dtype the bundle does not declare', () => {
    // OCR runs through ppu-paddle-ocr, which has no transformers.js dtype; asking for one
    // means a caller confused the two runtimes.
    expect(() => bundleDtype(defaultBundleForCapability('ocr'))).toThrow(/declares no runtime dtype/)
    expect(bundleDtype(defaultBundleForCapability('embedding'))).toBe('q8')
  })
})
