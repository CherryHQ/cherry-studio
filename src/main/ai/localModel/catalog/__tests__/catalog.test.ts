import { describe, expect, it } from 'vitest'

import { FUNASR_SUPPORTED_PLATFORM_KEYS } from '@shared/ai/localVoice'
import {
  DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY,
  LOCAL_MODEL_BUNDLE_IDS,
  LOCAL_MODEL_CAPABILITIES
} from '@shared/data/presets/localModel'

import { bundleDtype, bundleFile, defaultBundleForCapability, LOCAL_MODEL_BUNDLES, SHARED_ARTIFACTS } from '../catalog'
import type { ModelBundle } from '../types'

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

  it('pins every Kokoro v1.0 file with a digest and size and requires the Sherpa runtime', () => {
    const bundle = LOCAL_MODEL_BUNDLES['kokoro-int8-multi-lang-v1.0']

    expect(bundle.runtime).toEqual({ architecture: 'kokoro-v1' })
    expect(bundle.requires).toContain('sherpa-onnx')
    expect(bundle.files.length).toBeGreaterThan(0)
    expect(bundle.files.map((file) => file.relPath)).toEqual(
      expect.arrayContaining(['model.int8.onnx', 'voices.bin', 'tokens.txt'])
    )
    for (const file of bundle.files) {
      expect(file.sha256, `${file.relPath} has no sha256`).toMatch(/^[0-9a-f]{64}$/)
      expect(file.minBytes, `${file.relPath} has no size floor`).toBeGreaterThan(0)
    }
  })

  it.each(['kokoro-int8-multi-lang-v1.0', 'piper-pt-br-faber-medium', 'piper-pt-br-cadu-medium'] as const)(
    'pins every %s file to an immutable revision',
    (id) => {
      const bundle: ModelBundle = LOCAL_MODEL_BUNDLES[id]
      for (const file of bundle.files)
        for (const source of file.sources ?? []) expect(source.revision, file.relPath).toMatch(/^[0-9a-f]{40}$/)
      expect(bundle.provenance?.upstream.revision).toMatch(/^[0-9a-f]{40}$/)
    }
  )

  it.each(['faber', 'cadu'])('installs the Piper %s voice as model.onnx and requires the Sherpa runtime', (voice) => {
    const bundle: ModelBundle = LOCAL_MODEL_BUNDLES[`piper-pt-br-${voice}-medium` as keyof typeof LOCAL_MODEL_BUNDLES]
    const model = bundle.files.find((file) => file.relPath === 'model.onnx')

    expect(bundle.runtime).toEqual({ architecture: 'piper' })
    expect(bundle.requires).toContain('sherpa-onnx')
    expect(bundle.files.map((file) => file.relPath)).toEqual(expect.arrayContaining(['model.onnx', 'tokens.txt']))
    expect(bundle.files.filter((file) => file.relPath.endsWith('.onnx'))).toHaveLength(1)
    const sources = model?.sources ?? []
    expect(sources.length).toBeGreaterThan(0)
    for (const source of sources) expect(source.remoteFile).toMatch(new RegExp(`pt_BR-${voice}-medium\\.onnx$`))
    for (const file of bundle.files) expect(file.sha256, `${file.relPath} has no sha256`).toMatch(/^[0-9a-f]{64}$/)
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
