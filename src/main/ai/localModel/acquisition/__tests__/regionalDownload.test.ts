import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BundleFile } from '@cherrystudio/provider-registry'

import type { ModelBundle } from '../../installation/modelBundles'
import { downloadBundleFiles } from '../bundleDownload'
import { DOWNLOAD_IDLE_TIMEOUT_MS } from '../downloadEngine'
import { modelSourceOrder } from '../modelSource'

const CONTENT = 'verified regional weights'
const URLS = { china: 'https://modelscope.cn/weights', global: 'https://github.com/weights' }
const FILE: BundleFile = {
  key: 'weights',
  relPath: 'model.safetensors',
  urls: URLS,
  sha256: 'fa90a2ff5342eae2188f54999f47de29dec613bc5bd55eb7b40094ebe357a9e9',
  sizeBytes: CONTENT.length,
  minBytes: CONTENT.length,
  weight: 1
}
const BUNDLE: ModelBundle = {
  id: 'qwen3-tts-0.6b-customvoice-8bit',
  task: 'tts',
  runtime: { engine: 'mlx', architecture: 'qwen3-tts' },
  installDirKey: 'feature.tts.qwen3',
  files: [FILE]
}
let installDir: string

beforeEach(() => {
  vi.clearAllMocks()
  installDir = mkdtempSync(path.join(tmpdir(), 'regional-model-download-'))
})

afterEach(() => rmSync(installDir, { recursive: true, force: true }))

describe.each([
  { preference: 'china-first' as const, first: URLS.china, second: URLS.global },
  { preference: 'global-first' as const, first: URLS.global, second: URLS.china }
])('$preference model download', ({ preference, first, second }) => {
  it.each(['valid', 'corrupt', 'unreachable'])(
    'installs verified bytes when the preferred source is %s',
    async (state) => {
      const requested: string[] = []
      vi.mocked(net.fetch).mockImplementation(async (input) => {
        const url = String(input)
        requested.push(url)
        if (url === first && state === 'unreachable') throw new Error('network unavailable')
        return new Response(url === first && state === 'corrupt' ? 'corrupt weights' : CONTENT)
      })

      await downloadBundleFiles(BUNDLE, [FILE], {
        sourceOrder: modelSourceOrder(preference),
        signal: new AbortController().signal,
        installDir
      })

      expect(readFileSync(path.join(installDir, FILE.relPath), 'utf8')).toBe(CONTENT)
      expect(requested).toEqual(state === 'valid' ? [first] : [first, second])
    }
  )

  it('does not try the other region or install a file after cancellation', async () => {
    const controller = new AbortController()
    const requested: string[] = []
    vi.mocked(net.fetch).mockImplementation(async (input) => {
      requested.push(String(input))
      controller.abort()
      throw controller.signal.reason
    })

    await expect(
      downloadBundleFiles(BUNDLE, [FILE], {
        sourceOrder: modelSourceOrder(preference),
        signal: controller.signal,
        installDir
      })
    ).rejects.toThrow()

    expect(requested).toEqual([first])
    expect(existsSync(path.join(installDir, FILE.relPath))).toBe(false)
  })
})

describe('sticky backup mirror stall recovery', () => {
  afterEach(() => vi.useRealTimers())

  it('recovers back to the original mirror when the sticky backup mirror stops responding', async () => {
    vi.useFakeTimers()
    const file1: BundleFile = { ...FILE, key: 'cfg-1', relPath: 'cfg-1.json' }
    const file2: BundleFile = { ...FILE, key: 'cfg-2', relPath: 'cfg-2.json' }
    const file3: BundleFile = { ...FILE, key: 'cfg-3', relPath: 'cfg-3.json' }
    const requested: Array<{ url: string; step: number }> = []
    let file1GlobalFailed = false
    let step = 1
    let markStalled!: () => void
    const stalled = new Promise<void>((resolve) => {
      markStalled = resolve
    })

    vi.mocked(net.fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      requested.push({ url, step })
      if (url === URLS.global && !file1GlobalFailed) {
        file1GlobalFailed = true
        return new Response(null, { status: 503 })
      }
      if (url === URLS.china && step >= 2) {
        markStalled()
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), {
            once: true
          })
        })
      }
      return new Response(CONTENT)
    })

    const download = downloadBundleFiles({ ...BUNDLE, files: [file1, file2, file3] }, [file1, file2, file3], {
      sourceOrder: modelSourceOrder('global-first'),
      signal: new AbortController().signal,
      installDir,
      onProgress: (fraction) => {
        step = fraction >= 2 / 3 ? 3 : fraction >= 1 / 3 ? 2 : 1
      }
    })

    await stalled
    await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_TIMEOUT_MS)
    await download

    expect(requested).toEqual([
      { url: URLS.global, step: 1 },
      { url: URLS.china, step: 1 },
      { url: URLS.china, step: 2 },
      { url: URLS.global, step: 2 },
      { url: URLS.global, step: 3 }
    ])
    for (const file of [file1, file2, file3]) {
      expect(readFileSync(path.join(installDir, file.relPath), 'utf8')).toBe(CONTENT)
    }
  })
})
