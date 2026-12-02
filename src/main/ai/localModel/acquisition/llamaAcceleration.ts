import { app } from 'electron'
import { graphics } from 'systeminformation'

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
    const vendor = backend === 'cuda' ? /nvidia/i : /amd|advanced micro devices|ati technologies/i
    const matching = controllers.filter((gpu) => vendor.test(gpu.vendor))
    if (matching.length !== 1) return undefined
    const [gpu] = matching
    if (gpu.vramDynamic) return { kind: 'shared' }
    if (typeof gpu.memoryFree === 'number' && gpu.memoryFree >= 0) {
      return { kind: 'dedicated', freeBytes: gpu.memoryFree * 1024 ** 2 }
    }
  } catch {
    // Hardware inventories can be absent in VMs and on headless Linux.
  }
  return undefined
}

let detection: Promise<LlamaAcceleration | undefined> | undefined

/** The native loader checks driver compatibility. Vendor detection selects which archives to fetch. */
export function detectLlamaAcceleration(): Promise<LlamaAcceleration | undefined> {
  if (process.arch !== 'x64' || (process.platform !== 'win32' && process.platform !== 'linux')) {
    return Promise.resolve(undefined)
  }
  return (detection ??= app
    .getGPUInfo('basic')
    .then((info): LlamaAcceleration | undefined => {
      const devices = (info as { gpuDevice?: Array<{ vendorId: number }> }).gpuDevice ?? []
      if (devices.some((gpu) => gpu.vendorId === 0x10de)) return 'cuda'
      if (devices.some((gpu) => gpu.vendorId === 0x1002)) return 'vulkan'
      return undefined
    })
    .catch(() => undefined)
    .then((backend) => (selected = backend)))
}
