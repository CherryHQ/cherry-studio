import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { bundleFile, getModelBundle } from '../../catalog/catalog'
import type { BundleFile, ModelBundle } from '../../catalog/types'
import type * as DownloadEngineModule from '../downloadEngine'

const { streamToFileVerified, fetchTextVerified, writeFileAtomic } = vi.hoisted(() => ({
  streamToFileVerified: vi.fn(),
  fetchTextVerified: vi.fn(),
  writeFileAtomic: vi.fn()
}))

// The mirror-fallback loop and the verified writes have their own tests; keep the real
// loop here so URL order is what this file actually asserts.
vi.mock('../downloadEngine', async (importOriginal) => ({
  ...(await importOriginal<typeof DownloadEngineModule>()),
  streamToFileVerified,
  fetchTextVerified,
  writeFileAtomic
}))

const { downloadBundleFiles } = await import('../bundleDownload')

const WEIGHTS: BundleFile = {
  key: 'weights',
  relPath: 'onnx/model.onnx',
  repo: 'org/weights',
  remoteFile: 'model.onnx',
  sha256: 'a'.repeat(64),
  minBytes: 10,
  weight: 99
}

const DICT: BundleFile = {
  key: 'dictionary',
  relPath: 'dict.txt',
  repo: 'org/rec',
  remoteFile: 'inference.yml',
  sha256: 'b'.repeat(64),
  minBytes: 10,
  weight: 1,
  derivation: 'paddle_dict_from_inference_yml'
}

const BUNDLE: ModelBundle = {
  id: 'pp-ocrv6-medium',
  capability: 'ocr',
  installDirKey: 'feature.ocr.paddleocr',
  requires: ['onnxruntime-node'],
  files: [WEIGHTS, DICT]
}

const INSTALL_DIR = '/install'

function options(overrides: Partial<Parameters<typeof downloadBundleFiles>[2]> = {}) {
  return {
    sourceOrder: ['huggingface', 'modelscope'] as const,
    signal: new AbortController().signal,
    installDir: INSTALL_DIR,
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  streamToFileVerified.mockResolvedValue(undefined)
  fetchTextVerified.mockResolvedValue(
    ['PostProcess:', '  name: CTCLabelDecode', '  character_dict:', '  - a'].join('\n')
  )
  writeFileAtomic.mockResolvedValue(undefined)
})

describe('downloadBundleFiles', () => {
  it('streams a plain file to its install path from the first requested source', async () => {
    await downloadBundleFiles(BUNDLE, [WEIGHTS], options())

    expect(streamToFileVerified).toHaveBeenCalledWith(
      'https://huggingface.co/org/weights/resolve/main/model.onnx',
      path.join(INSTALL_DIR, 'onnx/model.onnx'),
      expect.objectContaining({ sha256: WEIGHTS.sha256 })
    )
  })

  it('honors an explicit ModelScope-first source order', async () => {
    await downloadBundleFiles(BUNDLE, [WEIGHTS], options({ sourceOrder: ['modelscope', 'huggingface'] }))

    expect(streamToFileVerified.mock.calls[0][0]).toContain('modelscope.cn')
  })

  it('falls back to the next requested source when the first is unreachable', async () => {
    streamToFileVerified.mockRejectedValueOnce(new Error('fetch failed'))

    await downloadBundleFiles(BUNDLE, [WEIGHTS], options())

    expect(streamToFileVerified.mock.calls[1][0]).toContain('modelscope.cn')
  })

  it.each(['verified', 'corrupt', 'aborted'] as const)('handles a %s detector from a sibling bundle', async (state) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sibling-detector-'))
    const bundle = getModelBundle('pp-ocrv6-medium-cyrillic')
    const detector = bundleFile(bundle, 'detection')
    const sibling = getModelBundle('pp-ocrv6-medium')
    const pathSpy = vi.spyOn(application, 'getPath').mockReturnValue(dir)
    const source = path.join(dir, bundleFile(sibling, 'detection').relPath)
    const controller = new AbortController()
    writeFileSync(source, 'detector fixture')
    if (state === 'corrupt') streamToFileVerified.mockRejectedValueOnce(new Error('sha256 mismatch'))
    if (state === 'aborted') {
      streamToFileVerified.mockImplementationOnce(async () => {
        controller.abort()
        controller.signal.throwIfAborted()
      })
    }

    try {
      const copy = downloadBundleFiles(bundle, [detector], options({ signal: controller.signal }))
      if (state === 'aborted') await expect(copy).rejects.toThrow(/abort/i)
      else await copy

      const urls = streamToFileVerified.mock.calls.map(([url]) => url)
      expect(urls).toEqual(
        state === 'corrupt'
          ? [
              pathToFileURL(source).href,
              'https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_det_onnx/resolve/61323801669c338b7891481ec7bac61ce31b576a/inference.onnx'
            ]
          : [pathToFileURL(source).href]
      )
      expect(pathSpy).toHaveBeenCalledWith(sibling.installDirKey)
    } finally {
      pathSpy.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('uses only the pinned sources declared for a file', async () => {
    const pinned: BundleFile = {
      ...WEIGHTS,
      repo: undefined,
      remoteFile: undefined,
      sizeBytes: 1_000,
      sources: [
        {
          source: 'modelscope',
          repo: 'org/pinned',
          revision: 'b'.repeat(40),
          remoteFile: 'nested/model.onnx'
        }
      ]
    }

    await downloadBundleFiles(BUNDLE, [pinned], options())

    expect(streamToFileVerified).toHaveBeenCalledTimes(1)
    expect(streamToFileVerified.mock.calls[0][0]).toBe(
      `https://www.modelscope.cn/models/org/pinned/resolve/${'b'.repeat(40)}/nested/model.onnx`
    )
  })

  it('writes a derived file from its transformed bytes, not the fetched ones', async () => {
    await downloadBundleFiles(BUNDLE, [DICT], options())

    // Streaming the fetched inference.yml to disk would write something that is not the
    // artifact ppu-paddle-ocr loads.
    expect(streamToFileVerified).not.toHaveBeenCalled()
    expect(fetchTextVerified).toHaveBeenCalledWith(
      'https://huggingface.co/org/rec/resolve/main/inference.yml',
      expect.objectContaining({ sha256: DICT.sha256 })
    )
    expect(writeFileAtomic).toHaveBeenCalledWith(path.join(INSTALL_DIR, 'dict.txt'), '\na\n')
  })

  it('reports progress weighted by file size, ending at a full bar', async () => {
    // Equal-share progress would hold the bar at 50% through a 99MB file and then sweep
    // the last 50% through a 1MB one.
    streamToFileVerified.mockImplementation(async (_url, _dest, opts) => opts.onProgress?.(1))
    const fractions: number[] = []

    await downloadBundleFiles(BUNDLE, [WEIGHTS, DICT], options({ onProgress: (f) => fractions.push(f) }))

    expect(fractions).toEqual([...fractions].sort((a, b) => a - b))
    expect(fractions).toContain(0.99)
    expect(fractions.at(-1)).toBe(1)
  })
})

it('fetches a pinned distribution URL without rewriting it as a model registry URL', async () => {
  const file: BundleFile = {
    key: 'weights',
    relPath: 'model.safetensors',
    urls: ['https://github.com/CherryHQ/cherry-studio/releases/download/runtime/model.safetensors'],
    sizeBytes: 99,
    minBytes: 99,
    weight: 1,
    sha256: 'a'.repeat(64)
  }
  await downloadBundleFiles({ ...BUNDLE, files: [file] }, [file], options())
  expect(streamToFileVerified.mock.calls[0][0]).toBe(
    'https://github.com/CherryHQ/cherry-studio/releases/download/runtime/model.safetensors'
  )
})
