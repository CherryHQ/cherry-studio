import type * as FsModule from 'node:fs/promises'
import { access } from 'node:fs/promises'
import path from 'node:path'

import { expect, it, vi } from 'vitest'

import { hasWindowsCudaLibraries } from '../llamaAcceleration'

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof FsModule>()),
  access: vi.fn()
}))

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
