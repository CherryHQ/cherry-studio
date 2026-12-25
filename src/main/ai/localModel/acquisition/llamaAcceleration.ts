import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { app } from 'electron'
import { graphics } from 'systeminformation'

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
      /\b(?:UHD|Iris|HD Graphics|Arc\(TM\) Graphics)\b/i.test(controller.model ?? ''))
  )
}

let usable: RuntimeAccelerator[] = []

export function availableLlamaAccelerators(): readonly RuntimeAccelerator[] {
  return usable
}

/** The server ships CUDA 12.4 on Windows and 12.8 on Linux. */
export function supportsBundledCuda(
  controllers: Awaited<ReturnType<typeof graphics>>['controllers'],
  platform = process.platform
) {
  return controllers.some((gpu) => {
    if (isVirtualAdapter(gpu) || gpuVendor(gpu.vendor, gpu.model) !== 'nvidia' || !gpu.memoryTotal) return false
    const [major, minor] = (gpu.driverVersion ?? '').split('.').map(Number)
    return (
      (platform === 'win32' && (major > 551 || (major === 551 && minor >= 61))) ||
      (platform === 'linux' && (major > 570 || (major === 570 && minor >= 26)))
    )
  })
}

export interface GpuInfo {
  name: string
  vendor?: LocalModelHardwareVendor
  memory?: ChatModelHost['gpuMemory']
}

function controllerMemory(
  gpu: Awaited<ReturnType<typeof graphics>>['controllers'][number]
): ChatModelHost['gpuMemory'] {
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
    vendor: gpuVendor(device.vendor, device.model),
    memory:
      candidates.length === 1 && (backend !== 'cuda' || matches.length === 1) ? controllerMemory(device) : undefined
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

let detection: Promise<void> | undefined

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

export async function detectLlamaAcceleration(): Promise<RuntimeAccelerator | undefined> {
  if (process.arch !== 'x64' || (process.platform !== 'win32' && process.platform !== 'linux')) {
    return undefined
  }
  await (detection ??= app
    .getGPUInfo('basic')
    // Chromium can disable rendering acceleration while the native inference driver still works.
    .catch(() => ({}))
    .then(async (info) => {
      const devices = (info as { gpuDevice?: Array<{ vendorId: number }> }).gpuDevice ?? []
      let nvidia = devices.some((gpu) => gpu.vendorId === 0x10de)
      let amd = devices.some((gpu) => gpu.vendorId === 0x1002)
      let intel = devices.some((gpu) => gpu.vendorId === 0x8086)
      let bundledCuda = false
      if (nvidia || !amd) {
        const { controllers } = await graphics().catch(() => ({ controllers: [] }))
        const physical = controllers.filter((controller) => !isVirtualAdapter(controller))
        bundledCuda = supportsBundledCuda(physical)
        nvidia ||= physical.some((controller) => gpuVendor(controller.vendor, controller.model) === 'nvidia')
        amd ||= physical.some((controller) => gpuVendor(controller.vendor, controller.model) === 'amd')
        intel ||= physical.some((controller) => gpuVendor(controller.vendor, controller.model) === 'intel')
      }
      if (!nvidia && !amd && !intel) return undefined
      usable = []
      if (bundledCuda) usable.push('cuda')
      if (await hasVulkanLoader()) usable.push('vulkan')
    })
    .catch((error) => {
      logger.warn('Failed to detect llama GPU acceleration, falling back to CPU', { error: String(error) })
    }))
  return availableLlamaAccelerators()[0]
}
