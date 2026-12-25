import type * as FsModule from 'node:fs/promises'
import { access } from 'node:fs/promises'
import path from 'node:path'

import { beforeEach, expect, it, vi } from 'vitest'

const { graphics, execFile } = vi.hoisted(() => ({ graphics: vi.fn(), execFile: vi.fn() }))
vi.mock('systeminformation', () => ({ graphics }))
vi.mock('node:child_process', () => ({ execFile }))

const { hasWindowsCudaLibraries, readGpu, sampleGpu } = await import('../llamaAcceleration')

/** `readMetalWorkingSetBytes` caches per-run results, so each case needs a fresh module. */
async function freshModule() {
  vi.resetModules()
  return await import('../llamaAcceleration')
}

beforeEach(() => {
  graphics.mockReset()
  execFile.mockReset()
})

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof FsModule>()),
  access: vi.fn()
}))

it('distinguishes free, total-only and shared GPU memory from the local graphics inventory', async () => {
  const gpu = { vendor: 'NVIDIA', model: 'GPU', bus: 'PCIe', vram: 8192, vramDynamic: false }
  const MiB = 1024 ** 2
  graphics.mockResolvedValueOnce({ controllers: [{ ...gpu, memoryUsed: 2048 }], displays: [] })
  expect((await readGpu('vulkan'))?.memory).toEqual({
    kind: 'dedicated',
    totalBytes: 8192 * MiB,
    freeBytes: 6144 * MiB
  })
  graphics.mockResolvedValueOnce({ controllers: [gpu], displays: [] })
  expect((await readGpu('cuda'))?.memory).toEqual({ kind: 'dedicated', totalBytes: 8192 * MiB, freeBytes: undefined })
  graphics.mockResolvedValueOnce({ controllers: [{ ...gpu, vramDynamic: true }], displays: [] })
  expect((await readGpu('vulkan'))?.memory).toEqual({ kind: 'shared' })
  graphics.mockResolvedValueOnce({ controllers: [gpu, gpu], displays: [] })
  expect((await readGpu('cuda'))?.memory).toBeUndefined()
})

it.each([
  { libraries: ['cublas64_11.dll', 'cublasLt64_11.dll', 'cudart64_110.dll'], supported: false },
  { libraries: ['cublas64_13.dll', 'cublasLt64_13.dll'], supported: true },
  { libraries: ['cublas64_12.dll', 'cublasLt64_12.dll', 'cudart64_12.dll'], supported: true },
  { libraries: ['cublas64_12.dll', 'cublasLt64_12.dll'], supported: false }
])('checks Windows CUDA runtime dependencies for $libraries', async ({ libraries, supported }) => {
  vi.mocked(access).mockImplementation(async (file) => {
    if (!libraries.includes(path.basename(String(file)))) throw new Error('File not found')
  })
  expect(await hasWindowsCudaLibraries()).toBe(supported)
})

const ADAPTER = { bus: 'PCIe', vram: 0, vramDynamic: false }
const INTEL_IGPU = { ...ADAPTER, vendor: 'Intel Corporation', model: 'Intel UHD Graphics' }

it('names the GPU the accelerated runtime targets rather than the first display adapter', async () => {
  const { readGpu } = await freshModule()
  graphics.mockResolvedValueOnce({
    controllers: [INTEL_IGPU, { ...ADAPTER, vendor: 'NVIDIA', model: 'NVIDIA GeForce RTX 4070' }],
    displays: []
  })
  expect(await readGpu('cuda')).toEqual({ name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia' })
})

it('does not mistake an Intel "Corporation" adapter for AMD under Vulkan', async () => {
  const { readGpu } = await freshModule()
  graphics.mockResolvedValueOnce({
    controllers: [INTEL_IGPU, { ...ADAPTER, vendor: 'Advanced Micro Devices, Inc.', model: 'AMD Radeon 890M' }],
    displays: []
  })
  expect(await readGpu('vulkan')).toEqual({ name: 'AMD Radeon 890M', vendor: 'amd', memory: { kind: 'shared' } })
})

it('checks CUDA_PATH/bin on Windows even when PATH omits the CUDA toolkit', async () => {
  const originalCudaPath = process.env.CUDA_PATH
  const cudaRoot = path.resolve(path.sep, 'cuda-toolkit-12')
  process.env.CUDA_PATH = cudaRoot
  try {
    const expectedDir = path.join(cudaRoot, 'bin')
    vi.mocked(access).mockImplementation(async (file) => {
      const target = String(file)
      if (
        path.dirname(target) === expectedDir &&
        ['cublas64_12.dll', 'cublasLt64_12.dll', 'cudart64_12.dll'].includes(path.basename(target))
      ) {
        return
      }
      throw new Error('File not found')
    })
    expect(await hasWindowsCudaLibraries()).toBe(true)
  } finally {
    if (originalCudaPath === undefined) delete process.env.CUDA_PATH
    else process.env.CUDA_PATH = originalCudaPath
  }
})

it('reports the vendor and dedicated VRAM capacity of an adapter even without llama backend selection', async () => {
  const { readGpu } = await freshModule()
  graphics.mockResolvedValueOnce({
    controllers: [
      { vendor: 'Intel Corporation', model: 'Intel Arc Pro B60', bus: 'PCIe', vram: 24576, vramDynamic: false }
    ],
    displays: []
  })
  expect(await readGpu(undefined)).toEqual({
    name: 'Intel Arc Pro B60',
    vendor: 'intel',
    memory: { kind: 'dedicated', totalBytes: 24576 * 1024 ** 2 }
  })
})

it('reports the vendor of the only adapter on a CPU-only machine', async () => {
  const { readGpu } = await freshModule()
  graphics.mockResolvedValueOnce({ controllers: [INTEL_IGPU], displays: [] })
  expect(await readGpu(undefined)).toEqual({ name: 'Intel UHD Graphics', vendor: 'intel' })
})

it('skips virtual display adapters and treats generic Windows AMD Radeon Graphics as shared memory', async () => {
  const virtualAdapter = {
    vendor: 'GameViewer',
    model: 'GameViewer Virtual Display Adapter',
    bus: '',
    vram: 0,
    vramDynamic: false
  }
  const amdIgpu = {
    vendor: 'Advanced Micro Devices, Inc.',
    model: 'AMD Radeon(TM) Graphics',
    bus: 'PCIe',
    vram: 512,
    vramDynamic: false
  }
  const { readGpu } = await freshModule()
  graphics.mockResolvedValueOnce({ controllers: [virtualAdapter, amdIgpu], displays: [] })
  expect(await readGpu(undefined)).toEqual({
    name: 'AMD Radeon(TM) Graphics',
    vendor: 'amd',
    memory: { kind: 'shared' }
  })

  graphics.mockResolvedValueOnce({ controllers: [virtualAdapter, amdIgpu], displays: [] })
  expect((await readGpu('vulkan'))?.memory).toEqual({ kind: 'shared' })
})

it('reads macOS Metal recommendedMaxWorkingSetSize when positive and ignores invalid/non-darwin results', async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    const mod1 = await freshModule()
    execFile.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(null, '26800603136\n', ''))
    expect(await mod1.readMetalWorkingSetBytes()).toBe(26_800_603_136)
    // Cached promise avoids spawning osascript twice in the same session.
    expect(await mod1.readMetalWorkingSetBytes()).toBe(26_800_603_136)
    expect(execFile).toHaveBeenCalledTimes(1)

    const mod2 = await freshModule()
    execFile.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(null, 'not-a-number', ''))
    expect(await mod2.readMetalWorkingSetBytes()).toBeUndefined()

    const mod3 = await freshModule()
    execFile.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(new Error('timeout'), '', ''))
    expect(await mod3.readMetalWorkingSetBytes()).toBeUndefined()

    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const mod4 = await freshModule()
    expect(await mod4.readMetalWorkingSetBytes()).toBeUndefined()
    expect(execFile).toHaveBeenCalledTimes(3)
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform)
  }
})

it('distinguishes an idle GPU from missing Apple driver counters', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    execFile.mockImplementationOnce((_cmd, _args, _opts, cb) =>
      cb(null, '"Device Utilization %"=0,"In use system memory (driver)"=1,"In use system memory"=1234', '')
    )
    expect(await sampleGpu()).toEqual({ gpu: 0, gpuBytes: 1234 })
    execFile.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(new Error('timeout'), '', ''))
    expect((await sampleGpu()).gpu).toBeUndefined()
  } finally {
    Object.defineProperty(process, 'platform', original)
  }
})
