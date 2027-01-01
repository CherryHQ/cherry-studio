import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { app } from 'electron'
import { graphics } from 'systeminformation'

import { loggerService } from '@logger'
import type { LocalModelHardwareVendor } from '@shared/data/presets/localModel'

export type GpuMemory =
  | { kind: 'shared'; limitBytes?: number }
  | { kind: 'dedicated'; freeBytes?: number; totalBytes?: number }

const logger = loggerService.withContext('gpuHardware')

const VIRTUAL_DISPLAY_RE =
  /\b(virtual|gameviewer|parsec|todesk|sunlogin|oray|iddsample|indirect display|microsoft basic|remote display|citrix|mirror driver)\b/i

export function isVirtualAdapter(controller: { vendor?: string; model?: string }): boolean {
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
  if (/radeon(?:\(tm\))?\s+(?:graphics|[678]\d{2}m|80\d0s)\b|radeon\s+vega\s*\d+\b/i.test(controller.model ?? '')) {
    return true
  }
  const reportedMiB = controller.memoryTotal ?? controller.vram ?? 0
  return /\bw\/\s*radeon\b|\bwith\s+radeon\b/i.test(cpuModel) && reportedMiB <= 4096
}

function isSharedGpu(controller: Parameters<typeof isIntegratedAmdGpu>[0]): boolean {
  return (
    !!controller.vramDynamic ||
    isIntegratedAmdGpu(controller) ||
    (gpuVendor(controller.vendor, controller.model) === 'intel' &&
      /\b(?:UHD|Iris|HD Graphics|Arc(?:\(TM\)|™)? Graphics)\b/i.test(controller.model ?? ''))
  )
}

export interface GpuInfo {
  name: string
  vendor?: LocalModelHardwareVendor
  memory?: GpuMemory
  utilization?: number
  temperature?: number
}

export interface GpuSample {
  gpu?: number
  gpuBytes?: number
  gpuTemp?: number
  vramFreeBytes?: number
}

function controllerMemory(gpu: Awaited<ReturnType<typeof graphics>>['controllers'][number]): GpuMemory | undefined {
  if (isSharedGpu(gpu)) return { kind: 'shared' }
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
export async function readGpu(backend: 'cuda' | 'vulkan' | undefined): Promise<GpuInfo | undefined> {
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
    vendor: gpuVendor(device.vendor, device.model),
    utilization:
      device.utilizationGpu !== undefined && device.utilizationGpu >= 0 && device.utilizationGpu <= 100
        ? device.utilizationGpu
        : undefined,
    temperature: device.temperatureGpu !== undefined && device.temperatureGpu > 0 ? device.temperatureGpu : undefined,
    memory:
      candidates.length === 1 && (backend !== 'cuda' || matches.length === 1) ? controllerMemory(device) : undefined
  }
}

export async function sampleGpu(backend?: 'cuda' | 'vulkan'): Promise<GpuSample> {
  if (process.platform === 'darwin') {
    return new Promise<GpuSample>((resolve) => {
      execFile('/usr/sbin/ioreg', ['-r', '-c', 'IOAccelerator', '-d', '1'], { timeout: 1500 }, (error, stdout) => {
        const value = !error && /"Device Utilization %"=(\d+)/.exec(stdout)
        const memory = !error && /"In use system memory"=(\d+)/.exec(stdout)
        resolve({ gpu: value ? Number(value[1]) : undefined, gpuBytes: memory ? Number(memory[1]) : undefined })
      })
    })
  }
  const device = await readGpu(backend)
  return {
    gpu: device?.utilization,
    gpuTemp: device?.temperature,
    vramFreeBytes: device?.memory?.kind === 'dedicated' ? device.memory.freeBytes : undefined
  }
}

export function gpuVendor(vendor = '', model = ''): LocalModelHardwareVendor | undefined {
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

// Chromium's rendering backend can be disabled even when the native Vulkan loader is present.
async function hasVulkanLoader(): Promise<boolean> {
  const windows = process.platform === 'win32'
  const pathsApi = windows ? path.win32 : path.posix
  const paths = windows
    ? [pathsApi.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'), ...(process.env.PATH ?? '').split(';')]
    : [
        '/usr/lib',
        '/usr/lib64',
        '/usr/lib/x86_64-linux-gnu',
        '/lib/x86_64-linux-gnu',
        ...(process.env.LD_LIBRARY_PATH ?? '').split(':')
      ]
  const names = windows ? ['vulkan-1.dll'] : ['libvulkan.so.1', 'libvulkan.so']
  return Promise.any(
    paths.filter(pathsApi.isAbsolute).flatMap((dir) => names.map((name) => access(pathsApi.join(dir, name))))
  ).then(
    () => true,
    () => false
  )
}

export async function probeGpuCapabilities() {
  const info = await app.getGPUInfo('basic').catch((error) => {
    logger.debug('GPU inventory unavailable from Chromium', { error: String(error) })
    return {}
  })
  const devices = (info as { gpuDevice?: Array<{ vendorId: number }> }).gpuDevice ?? []
  const { controllers } = await graphics().catch(() => ({ controllers: [] }))
  const physical = controllers.filter((controller) => !isVirtualAdapter(controller))
  const hasGpu =
    devices.some(({ vendorId }) => vendorId === 0x10de || vendorId === 0x1002 || vendorId === 0x8086) ||
    physical.some((controller) => gpuVendor(controller.vendor, controller.model) !== undefined)
  return { controllers: physical, vulkanLoader: hasGpu && (await hasVulkanLoader()) }
}
