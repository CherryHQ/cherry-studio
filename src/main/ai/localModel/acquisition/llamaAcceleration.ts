import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { app } from 'electron'
import type * as LlamaApi from 'node-llama-cpp'
import { graphics } from 'systeminformation'

import { application } from '@application'
import { loggerService } from '@logger'
import type { LocalModelHardwareVendor } from '@shared/data/presets/localModel'

import type { ChatModelHost } from '../capabilities/llm/memoryFit'
import type { RuntimeAccelerator } from './runtimeArtifacts'

const logger = loggerService.withContext('llamaAcceleration')

const VIRTUAL_DISPLAY_RE =
  /\b(virtual|gameviewer|parsec|todesk|sunlogin|oray|iddsample|indirect display|microsoft basic|remote display|citrix|mirror driver)\b/i

function isVirtualAdapter(controller: { vendor?: string; model?: string }): boolean {
  return VIRTUAL_DISPLAY_RE.test(controller.model ?? '') || VIRTUAL_DISPLAY_RE.test(controller.vendor ?? '')
}

function isIntegratedAmdGpu(
  controller: {
    vendor?: string
    model?: string
    vramDynamic?: boolean
    memoryTotal?: number | null
    vram?: number | null
  },
  cpuModel = os.cpus()[0]?.model ?? ''
): boolean {
  if (gpuVendor(controller.vendor, controller.model) !== 'amd') return false
  if (controller.vramDynamic === true) return true
  if (/radeon(?:\(tm\))?\s+graphics\b|radeon\s+(?:[678]\d{2}m|80\d0s|vega\s*\d+)\b/i.test(controller.model ?? '')) {
    return true
  }
  const reportedMiB = controller.memoryTotal ?? controller.vram ?? 0
  return /\bw\/\s*radeon\b|\bwith\s+radeon\b/i.test(cpuModel) && reportedMiB <= 4096
}

let usable: RuntimeAccelerator[] = []

export function availableLlamaAccelerators(): readonly RuntimeAccelerator[] {
  return usable
}

export interface GpuInfo {
  utilization?: number
  temperature?: number
  name: string
  vendor?: LocalModelHardwareVendor
  memory?: ChatModelHost['gpuMemory']
}

function controllerMemory(
  gpu: Awaited<ReturnType<typeof graphics>>['controllers'][number]
): ChatModelHost['gpuMemory'] {
  if (gpu.vramDynamic || isIntegratedAmdGpu(gpu)) return { kind: 'shared' }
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
  return undefined
}

// Use one inventory sample for identity, capacity and pressure. An ambiguous device has no reliable budget.
export async function readGpu(backend: RuntimeAccelerator | undefined): Promise<GpuInfo | undefined> {
  const inventory = await graphics().catch(() => undefined)
  const devices = inventory?.controllers.filter((c) => c.model?.trim() && !isVirtualAdapter(c)) ?? []
  const preferred: readonly LocalModelHardwareVendor[] =
    backend === 'cuda' ? ['nvidia'] : backend === 'vulkan' ? ['nvidia', 'amd'] : []
  const matches = devices.filter((c) => {
    const vendor = gpuVendor(c.vendor, c.model)
    return vendor && preferred.includes(vendor)
  })
  const candidates = matches.length ? matches : devices
  const device = candidates[0]
  if (!device) return undefined
  return {
    name: device.model.trim(),
    utilization: device.utilizationGpu,
    temperature: device.temperatureGpu,
    vendor: gpuVendor(device.vendor, device.model),
    memory:
      candidates.length === 1 && (backend !== 'cuda' || matches.length === 1) ? controllerMemory(device) : undefined
  }
}

type GpuSample = { gpu?: number; gpuBytes?: number; gpuTemp?: number; vramFreeBytes?: number }
export async function sampleGpu(): Promise<GpuSample> {
  if (process.platform === 'darwin') {
    return new Promise<GpuSample>((resolve) => {
      execFile('/usr/sbin/ioreg', ['-r', '-c', 'IOAccelerator', '-d', '1'], { timeout: 1500 }, (error, stdout) => {
        const value = !error && /"Device Utilization %"=(\d+)/.exec(stdout)
        const memory = !error && /"In use system memory"=(\d+)/.exec(stdout)
        resolve({ gpu: value ? Number(value[1]) : undefined, gpuBytes: memory ? Number(memory[1]) : undefined })
      })
    })
  }
  const device = await readGpu(await detectLlamaAcceleration())
  return {
    gpu: device?.utilization,
    gpuTemp: device?.temperature,
    vramFreeBytes: device?.memory?.kind === 'dedicated' ? device.memory.freeBytes : undefined
  }
}

function gpuVendor(vendor = '', model = ''): LocalModelHardwareVendor | undefined {
  if (/nvidia/i.test(vendor)) return 'nvidia'
  if (/\bamd\b|advanced micro devices|\bati\b/i.test(vendor)) return 'amd'
  if (/intel/i.test(vendor)) return 'intel'
  if (/apple/i.test(vendor)) return 'apple'
  if (model) {
    if (/nvidia|geforce|rtx|gtx/i.test(model)) return 'nvidia'
    if (/\bamd\b|radeon/i.test(model)) return 'amd'
    if (/\bintel\b|iris|uhd\s+graphics|arc\b/i.test(model)) return 'intel'
    if (/\bapple\b/i.test(model)) return 'apple'
  }
  return undefined
}

let metalWorkingSet: Promise<number | undefined> | undefined

/** Reads macOS Metal `recommendedMaxWorkingSetSize` once per process; returns undefined elsewhere or on error. */
export function readMetalWorkingSetBytes(): Promise<number | undefined> {
  if (process.platform !== 'darwin') return Promise.resolve(undefined)
  return (metalWorkingSet ??= new Promise<number | undefined>((resolve) => {
    execFile(
      'osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        'ObjC.import("Metal"); const d = $.MTLCreateSystemDefaultDevice(); d.isNil() ? "" : String(d.recommendedMaxWorkingSetSize);'
      ],
      { timeout: 2000 },
      (error, stdout) => {
        if (error) {
          resolve(undefined)
          return
        }
        const bytes = Number(String(stdout).trim())
        resolve(Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined)
      }
    )
  }))
}

let detection: Promise<RuntimeAccelerator | undefined> | undefined

/** The pinned Windows CUDA backends link against cuBLAS 13 or CUDA 12. The upstream driver probe also accepts CUDA 11. */
export async function hasWindowsCudaLibraries(): Promise<boolean> {
  const cudaEnvDirs = Object.entries(process.env)
    .filter(([key, value]) => Boolean(value) && /^CUDA_PATH(?:_V(?:12|13)_.*)?$/i.test(key))
    .map(([, value]) => path.join(value!, 'bin'))
  const dirs = [path.dirname(process.execPath), ...cudaEnvDirs, ...(process.env.PATH ?? '').split(path.delimiter)]
  if (process.env.SystemRoot) dirs.push(path.join(process.env.SystemRoot, 'System32'))
  const searchPaths = [...new Set(dirs.filter((dir) => path.isAbsolute(dir)))]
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

/** The native loader checks driver compatibility. Vendor detection selects which archives to fetch. */
export function detectLlamaAcceleration(): Promise<RuntimeAccelerator | undefined> {
  if (process.arch !== 'x64' || (process.platform !== 'win32' && process.platform !== 'linux')) {
    return Promise.resolve(undefined)
  }
  return (detection ??= app
    .getGPUInfo('basic')
    .then(async (info): Promise<RuntimeAccelerator | undefined> => {
      const devices = (info as { gpuDevice?: Array<{ vendorId: number }> }).gpuDevice ?? []
      let nvidia = devices.some((gpu) => gpu.vendorId === 0x10de)
      let amd = devices.some((gpu) => gpu.vendorId === 0x1002)
      if (!nvidia && !amd) {
        const { controllers } = await graphics().catch(() => ({ controllers: [] }))
        const physical = controllers.filter((controller) => !isVirtualAdapter(controller))
        nvidia = physical.some((controller) => gpuVendor(controller.vendor, controller.model) === 'nvidia')
        amd = physical.some((controller) => gpuVendor(controller.vendor, controller.model) === 'amd')
      }
      if (!nvidia && !amd) return undefined
      const entry = createRequire(application.getPath('app.root') + '/').resolve('node-llama-cpp')
      const api: typeof LlamaApi = await import(pathToFileURL(entry).href)
      const supported = await api.getLlamaGpuTypes('supported')
      const cuda =
        nvidia && supported.includes('cuda') && (process.platform !== 'win32' || (await hasWindowsCudaLibraries()))
      usable = [...(cuda ? (['cuda'] as const) : []), ...(supported.includes('vulkan') ? (['vulkan'] as const) : [])]
      return usable[0]
    })
    .catch((error) => {
      logger.warn('Failed to detect llama GPU acceleration, falling back to CPU', { error: String(error) })
      return undefined
    }))
}
