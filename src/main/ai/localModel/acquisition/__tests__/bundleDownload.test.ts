import path from 'node:path'

import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
  const pinnedGguf = (name: string): BundleFile => ({
    key: name,
    relPath: name,
    sizeBytes: 1000,
    minBytes: 1000,
    weight: 1,
    sha256: WEIGHTS.sha256,
    sources: [
      { source: 'huggingface', repo: 'org/model', remoteFile: name, revision: 'a'.repeat(40) },
      { source: 'hf-mirror', repo: 'org/model', remoteFile: name, revision: 'a'.repeat(40) },
      { source: 'modelscope', repo: 'org/model', remoteFile: name, revision: 'b'.repeat(40) }
    ]
  })

  it('probes a missing GGUF once per source and reuses the fastest valid route for every shard', async () => {
    const fetch = vi.mocked(net.fetch)
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const pending = Promise.withResolvers<Response>()
    try {
      fetch.mockImplementation(async (url) => {
        if (String(url).includes('huggingface.co')) return new Response('<html>')
        if (String(url).includes('hf-mirror.com')) return pending.promise
        return new Response('GGUF')
      })
      const files = [pinnedGguf('part-1.gguf'), pinnedGguf('part-2.gguf')]
      const installing = downloadBundleFiles(
        BUNDLE,
        files,
        options({ sourceOrder: ['huggingface', 'hf-mirror', 'modelscope'] })
      )
      await new Promise<void>((resolve) => setImmediate(resolve))
      clock.mockReturnValue(25)
      pending.resolve(new Response('GGUF'))
      streamToFileVerified.mockRejectedValueOnce(new Error('checksum mismatch'))
      await installing
      expect(fetch).toHaveBeenCalledTimes(3)
      expect(
        fetch.mock.calls.every(
          ([url, init]) =>
            String(url).endsWith('part-1.gguf') && new Headers(init?.headers).get('Range') === 'bytes=0-3'
        )
      ).toBe(true)
      expect(streamToFileVerified.mock.calls.map(([url]) => new URL(url).hostname)).toEqual([
        'www.modelscope.cn',
        'hf-mirror.com',
        'www.modelscope.cn'
      ])
    } finally {
      clock.mockRestore()
    }
  })

  it('cancels a mirror probe without starting the full download', async () => {
    const controller = new AbortController()
    vi.mocked(net.fetch).mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
        })
    )
    const installing = downloadBundleFiles(BUNDLE, [pinnedGguf('weights.gguf')], options({ signal: controller.signal }))
    controller.abort()
    await expect(installing).rejects.toMatchObject({ name: 'AbortError' })
    expect(streamToFileVerified).not.toHaveBeenCalled()
  })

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
