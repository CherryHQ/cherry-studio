import { execFile } from 'node:child_process'
import { readdir, readlink } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { loggerService } from '@logger'

const logger = loggerService.withContext('npuDetection')
const execFileAsync = promisify(execFile)

/** Linux accel drivers that front an NPU, by the name the page shows for them. */
const LINUX_NPU_DRIVERS: Record<string, string> = { amdxdna: 'AMD XDNA NPU', intel_vpu: 'Intel NPU' }
const WINDOWS_NPU_QUERY =
  'Get-CimInstance Win32_PnPEntity -Filter "PNPClass=\'ComputeAccelerator\'" | Select-Object -First 1 -ExpandProperty Name'

let npuName: Promise<string | undefined> | undefined

/**
 * The NPU this machine exposes, if any. Shown so users know it was seen; nothing runs on
 * it. Read once per run, and a failed probe reads as no NPU.
 */
export function readNpuName(): Promise<string | undefined> {
  return (npuName ??= detectNpu().catch((error) => {
    logger.warn('NPU detection failed', error as Error)
    return undefined
  }))
}

async function detectNpu(): Promise<string | undefined> {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'Apple Neural Engine' : undefined
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_NPU_QUERY],
      { timeout: 10_000, windowsHide: true }
    )
    return stdout.trim() || undefined
  }
  if (process.platform !== 'linux') return undefined
  const devices = await readdir('/sys/class/accel').catch(() => [])
  for (const device of devices) {
    const driver = await readlink(path.join('/sys/class/accel', device, 'device', 'driver')).catch(() => '')
    const name = LINUX_NPU_DRIVERS[path.basename(driver)]
    if (name) return name
  }
  return undefined
}
