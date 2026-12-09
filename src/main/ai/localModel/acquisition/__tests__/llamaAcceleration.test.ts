import type * as FsModule from 'node:fs/promises'
import { access } from 'node:fs/promises'
import path from 'node:path'

import { beforeEach, expect, it, vi } from 'vitest'

const { graphics } = vi.hoisted(() => ({ graphics: vi.fn() }))
vi.mock('systeminformation', () => ({ graphics }))

const { hasWindowsCudaLibraries, readLlamaGpuMemory } = await import('../llamaAcceleration')

/** `readGpu` reads the adapters once per run, so each case needs its own module instance. */
async function freshReadGpu() {
  vi.resetModules()
  return (await import('../llamaAcceleration')).readGpu
}

beforeEach(() => graphics.mockReset())

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof FsModule>()),
  access: vi.fn()
}))

it('distinguishes free, total-only and shared GPU memory from the local graphics inventory', async () => {
  const gpu = { vendor: 'NVIDIA', model: 'GPU', bus: 'PCIe', vram: 8192, vramDynamic: false }
  const MiB = 1024 ** 2
  graphics.mockResolvedValueOnce({ controllers: [{ ...gpu, memoryUsed: 2048 }], displays: [] })
  expect(await readLlamaGpuMemory('vulkan')).toEqual({
    kind: 'dedicated',
    totalBytes: 8192 * MiB,
    freeBytes: 6144 * MiB
  })
  graphics.mockResolvedValueOnce({ controllers: [gpu], displays: [] })
  expect(await readLlamaGpuMemory('cuda')).toEqual({ kind: 'dedicated', totalBytes: 8192 * MiB, freeBytes: undefined })
  graphics.mockResolvedValueOnce({ controllers: [{ ...gpu, vramDynamic: true }], displays: [] })
  expect(await readLlamaGpuMemory('vulkan')).toEqual({ kind: 'shared' })
  graphics.mockResolvedValueOnce({ controllers: [gpu, gpu], displays: [] })
  expect(await readLlamaGpuMemory('cuda')).toBeUndefined()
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
  const readGpu = await freshReadGpu()
  graphics.mockResolvedValueOnce({
    controllers: [INTEL_IGPU, { ...ADAPTER, vendor: 'NVIDIA', model: 'NVIDIA GeForce RTX 4070' }],
    displays: []
  })
  expect(await readGpu('cuda')).toEqual({ name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia' })
})

it('does not mistake an Intel "Corporation" adapter for AMD under Vulkan', async () => {
  const readGpu = await freshReadGpu()
  graphics.mockResolvedValueOnce({
    controllers: [INTEL_IGPU, { ...ADAPTER, vendor: 'Advanced Micro Devices, Inc.', model: 'AMD Radeon 890M' }],
    displays: []
  })
  expect(await readGpu('vulkan')).toEqual({ name: 'AMD Radeon 890M', vendor: 'amd' })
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

it('reports the vendor of the only adapter on a CPU-only machine', async () => {
  const readGpu = await freshReadGpu()
  graphics.mockResolvedValueOnce({ controllers: [INTEL_IGPU], displays: [] })
  expect(await readGpu(undefined)).toEqual({ name: 'Intel UHD Graphics', vendor: 'intel' })
})
