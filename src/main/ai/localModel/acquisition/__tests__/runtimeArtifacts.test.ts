import { readFileSync } from 'node:fs'

import { describe, expect, it, vi } from 'vitest'

import { FUNASR_SUPPORTED_PLATFORM_KEYS } from '@shared/ai/localVoice'

import { SHARED_ARTIFACTS, getRuntimeRelease, runtimeArchives, isArtifactSupported } from '../runtimeArtifacts'

const artifacts = Object.values(SHARED_ARTIFACTS)
describe('runtime artifacts', () => {
  it.each(artifacts)('$id ships a complete file set for each platform it supports', (artifact) => {
    for (const platform of Object.keys(artifact.platforms)) {
      for (const files of runtimeArchives(getRuntimeRelease(artifact, platform)!)) {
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
    }
  })

  it.each(artifacts)('$id installs each platform into its own directory', (artifact) => {
    const subdirs = Object.values(artifact.platforms).map((files) => files.installSubdir)
    expect(new Set(subdirs).size).toBe(subdirs.length)
  })

  it.each(['linux-x64', 'win32-x64'])('separates the %s base from complete accelerator groups', (platform) => {
    const artifact = SHARED_ARTIFACTS['node-llama-cpp']
    const release = getRuntimeRelease(artifact, platform)!
    expect(release.base).not.toHaveProperty('accelerators')
    expect(release.base.entryFile).toBe('llama-addon.node')
    expect(release.accelerators?.cuda?.map((item) => item.entryFile)).toEqual([
      expect.stringMatching(/ggml-cuda/),
      'llama-addon.node'
    ])
    expect(release.accelerators?.vulkan?.map((item) => item.entryFile)).toEqual(['llama-addon.node'])
    expect(new Set(runtimeArchives(release).map((item) => item.installSubdir)).size).toBe(4)
    expect(getRuntimeRelease(artifact, 'darwin-arm64')?.accelerators).toBeUndefined()
    expect(getRuntimeRelease(artifact, 'darwin-x64')).toBeUndefined()
  })

  it.each(['linux-x64', 'win32-x64'])(
    'can install the %s CUDA backend without a local toolkit or a second server',
    (platform) => {
      const release = getRuntimeRelease(SHARED_ARTIFACTS['llama-server'], platform)!
      const cuda = release.accelerators?.cuda ?? []
      expect(cuda.map((item) => item.entryFile)).toEqual([
        expect.stringMatching(/cudart/),
        expect.stringMatching(/ggml-cuda/)
      ])
      expect(cuda[0].supportFiles).toEqual([
        expect.stringMatching(/cublas64|cublas[.]/),
        expect.stringMatching(/cublasLt/)
      ])
      expect(release.base.supportFiles.some((file) => file.includes('ggml-vulkan'))).toBe(true)
      expect(new Set(runtimeArchives(release).map((item) => item.installSubdir)).size).toBe(3)
      for (const archive of cuda) {
        expect(archive.tarballUrls).toEqual([expect.stringContaining('/ggml-org/llama.cpp/releases/download/b12892/')])
        expect(archive.downloadBytes).toBeGreaterThan(0)
        expect(archive.installedBytes).toBeGreaterThan(0)
      }
    }
  )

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
})
