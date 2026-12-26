import type { graphics } from 'systeminformation'

import { gpuVendor, isVirtualAdapter, probeGpuCapabilities } from './gpuHardware'
import type { RuntimeAccelerator } from './runtimeArtifacts'

const usable: RuntimeAccelerator[] = []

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

let detection: Promise<void> | undefined

export async function detectLlamaAcceleration(): Promise<RuntimeAccelerator | undefined> {
  if (process.arch !== 'x64' || (process.platform !== 'win32' && process.platform !== 'linux')) {
    return undefined
  }
  await (detection ??= probeGpuCapabilities().then(({ controllers, vulkanLoader }) => {
    if (supportsBundledCuda(controllers)) usable.push('cuda')
    if (vulkanLoader) usable.push('vulkan')
  }))
  return usable[0]
}
