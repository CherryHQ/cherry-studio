import { access } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { app } from 'electron'
import type * as LlamaApi from 'node-llama-cpp'
import { graphics } from 'systeminformation'

import { application } from '@application'

import type { ChatModelHost } from '../capabilities/llm/memoryFit'

export type LlamaAcceleration = 'cuda' | 'vulkan'

let selected: LlamaAcceleration | undefined

export function selectedLlamaAcceleration(): LlamaAcceleration | undefined {
  return selected
}

/** A driver may expose its capacity but omit current free VRAM. Such a device has an unknown budget. */
export async function readLlamaGpuMemory(backend: LlamaAcceleration | undefined): Promise<ChatModelHost['gpuMemory']> {
  if (!backend) return undefined
  try {
    const { controllers } = await graphics()
    const vendor = backend === 'cuda' ? /nvidia/i : /nvidia|amd|advanced micro devices|ati technologies/i
    const matching = controllers.filter((gpu) => vendor.test(gpu.vendor))
    if (matching.length !== 1) return undefined
    const [gpu] = matching
    if (gpu.vramDynamic) return { kind: 'shared' }
    const totalMiB = gpu.memoryTotal ?? gpu.vram ?? 0
    const totalBytes = Number.isFinite(totalMiB) && totalMiB > 0 ? totalMiB * 1024 ** 2 : undefined
    const usedMiB = gpu.memoryUsed
    const freeMiB =
      gpu.memoryFree ??
      (totalBytes !== undefined && usedMiB !== undefined && usedMiB >= 0 && usedMiB <= totalMiB
        ? totalMiB - usedMiB
        : undefined)
    const freeBytes =
      freeMiB !== undefined && Number.isFinite(freeMiB) && freeMiB >= 0
        ? Math.min(totalBytes ?? Infinity, freeMiB * 1024 ** 2)
        : undefined
    if (totalBytes !== undefined || freeBytes !== undefined) return { kind: 'dedicated', freeBytes, totalBytes }
  } catch {
    // Hardware inventories can be absent in VMs and on headless Linux.
  }
  return undefined
}

let detection: Promise<LlamaAcceleration | undefined> | undefined

/** The pinned Windows CUDA backends link against cuBLAS 13 or CUDA 12. The upstream driver probe also accepts CUDA 11. */
export async function hasWindowsCudaLibraries(): Promise<boolean> {
  const dirs = [path.dirname(process.execPath), ...(process.env.PATH ?? '').split(path.delimiter)]
  if (process.env.SystemRoot) dirs.push(path.join(process.env.SystemRoot, 'System32'))
  const searchPaths = dirs.filter((dir) => path.isAbsolute(dir))
  const has = (dll: string) =>
    Promise.any(searchPaths.map((dir) => access(path.join(dir, dll)))).then(
      () => true,
      () => false
    )
  const [cuda13, cuda12] = await Promise.all([
    Promise.all(['cublas64_13.dll', 'cublasLt64_13.dll'].map(has)),
    Promise.all(['cublas64_12.dll', 'cublasLt64_12.dll', 'cudart64_12.dll'].map(has))
  ])
  return cuda13.every(Boolean) || cuda12.every(Boolean)
}

export function selectCpuFallback(): void {
  selected = undefined
  detection = Promise.resolve(undefined)
}

/** The native loader checks driver compatibility. Vendor detection selects which archives to fetch. */
export function detectLlamaAcceleration(): Promise<LlamaAcceleration | undefined> {
  if (process.arch !== 'x64' || (process.platform !== 'win32' && process.platform !== 'linux')) {
    return Promise.resolve(undefined)
  }
  return (detection ??= app
    .getGPUInfo('basic')
    .then(async (info): Promise<LlamaAcceleration | undefined> => {
      const devices = (info as { gpuDevice?: Array<{ vendorId: number }> }).gpuDevice ?? []
      const nvidia = devices.some((gpu) => gpu.vendorId === 0x10de)
      if (!nvidia && !devices.some((gpu) => gpu.vendorId === 0x1002)) return undefined
      const entry = createRequire(application.getPath('app.root') + '/').resolve('node-llama-cpp')
      const api: typeof LlamaApi = await import(pathToFileURL(entry).href)
      const supported = await api.getLlamaGpuTypes('supported')
      if (nvidia && supported.includes('cuda') && (process.platform !== 'win32' || (await hasWindowsCudaLibraries())))
        return 'cuda'
      if (supported.includes('vulkan')) return 'vulkan'
      return undefined
    })
    .catch(() => undefined)
    .then((backend) => (selected = backend)))
}
