import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BundleFile } from '@cherrystudio/provider-registry'

import type { ModelBundle } from '../../installation/modelBundles'
import { downloadBundleFiles } from '../bundleDownload'

const bytes = 'weight fixture'
const config = 'PostProcess:\n  character_dict:\n  - a'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const fetchMock = vi.mocked(net.fetch)

const WEIGHTS: BundleFile = {
  key: 'weights',
  relPath: 'onnx/model.onnx',
  repo: 'org/weights',
  remoteFile: 'model.onnx',
  sha256: digest(bytes),
  minBytes: 10,
  weight: 99
}

const DICT: BundleFile = {
  key: 'dictionary',
  relPath: 'dict.txt',
  repo: 'org/rec',
  remoteFile: 'inference.yml',
  sha256: digest(config),
  minBytes: 10,
  weight: 1,
  derivation: 'paddle_dict_from_inference_yml'
}

const BUNDLE: ModelBundle = {
  id: 'pp-ocrv6-medium',
  task: 'ocr',
  runtime: { engine: 'paddle-ocr' },
  installDirKey: 'feature.ocr.paddleocr',
  files: [WEIGHTS, DICT]
}

let installDir: string

function options(overrides: Partial<Parameters<typeof downloadBundleFiles>[2]> = {}) {
  return {
    sourceOrder: ['huggingface', 'modelscope'] as const,
    signal: new AbortController().signal,
    installDir,
    ...overrides
  }
}

beforeEach(() => {
  installDir = mkdtempSync(path.join(tmpdir(), 'bundle-download-'))
  fetchMock.mockReset().mockImplementation(async (url) => {
    const body = String(url).endsWith('inference.yml') ? config : bytes
    return new Response(body, { headers: { 'content-length': String(body.length) } })
  })
})

afterEach(() => rmSync(installDir, { recursive: true, force: true }))

describe('downloadBundleFiles', () => {
  it('streams a plain file to its install path from the first requested source', async () => {
    await downloadBundleFiles(BUNDLE, [WEIGHTS], options())

    expect(fetchMock.mock.calls[0][0]).toBe('https://huggingface.co/org/weights/resolve/main/model.onnx')
    expect(readFileSync(path.join(installDir, WEIGHTS.relPath), 'utf8')).toBe(bytes)
  })

  it('does not announce completion before a corrupt mirror has been replaced', async () => {
    fetchMock.mockResolvedValueOnce(new Response('bad', { headers: { 'content-length': '3' } }))
    const completed: number[] = []
    await downloadBundleFiles(
      BUNDLE,
      [WEIGHTS],
      options({
        onProgress: (f) => {
          if (f === 1) completed.push(fetchMock.mock.calls.length)
        }
      })
    )
    expect(completed).toEqual([2])
    expect(readFileSync(path.join(installDir, WEIGHTS.relPath), 'utf8')).toBe(bytes)
  })

  it('honors an explicit ModelScope-first source order', async () => {
    await downloadBundleFiles(BUNDLE, [WEIGHTS], options({ sourceOrder: ['modelscope', 'huggingface'] }))

    expect(fetchMock.mock.calls[0][0]).toContain('modelscope.cn')
  })

  it('falls back to the next requested source when the first is unreachable', async () => {
    fetchMock.mockRejectedValueOnce(new Error('fetch failed'))

    await downloadBundleFiles(BUNDLE, [WEIGHTS], options())

    expect(fetchMock.mock.calls[1][0]).toContain('modelscope.cn')
  })

  it('names the mirror actually serving the file after a fallback', async () => {
    fetchMock.mockRejectedValueOnce(new Error('fetch failed'))
    const hosts: string[] = []

    await downloadBundleFiles(BUNDLE, [WEIGHTS], options({ onSource: (host) => hosts.push(host) }))

    expect(hosts).toEqual(['huggingface.co', 'www.modelscope.cn'])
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

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://www.modelscope.cn/models/org/pinned/resolve/${'b'.repeat(40)}/nested/model.onnx`
    )
  })

  it('writes a derived file from its transformed bytes, not the fetched ones', async () => {
    await downloadBundleFiles(BUNDLE, [DICT], options())

    expect(fetchMock.mock.calls[0][0]).toBe('https://huggingface.co/org/rec/resolve/main/inference.yml')
    expect(readFileSync(path.join(installDir, DICT.relPath), 'utf8')).toBe('\na\n')
  })

  it('reports progress weighted by file size, ending at a full bar', async () => {
    // Equal-share progress would hold the bar at 50% through a 99MB file and then sweep
    // the last 50% through a 1MB one.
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
    sha256: digest(bytes)
  }
  await downloadBundleFiles({ ...BUNDLE, files: [file] }, [file], options())
  expect(fetchMock.mock.calls[0][0]).toBe(
    'https://github.com/CherryHQ/cherry-studio/releases/download/runtime/model.safetensors'
  )
})

it('passes catalog sizeBytes for qwen3-embedding-0.6b weights so range resume is enabled', async () => {
  const { getBuiltinBundle } = await import('../../installation/modelBundles')
  const embedding = getBuiltinBundle('qwen3-embedding-0.6b')
  const weights = embedding.files.find((file) => file.key === 'weights')!
  fetchMock.mockImplementation(async () => new Response(null, { status: 503 }))
  await expect(downloadBundleFiles(embedding, [weights], options())).rejects.toThrow(/HTTP 503/)
  const ranges = fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('range'))
  expect(ranges).toContain('bytes=0-8388607')
})
