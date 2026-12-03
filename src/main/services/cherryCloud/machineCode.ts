import { createHmac } from 'node:crypto'

import { uuid } from 'systeminformation'

const MACHINE_ID_PATTERN = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/

function isValidMachineId(value: string): boolean {
  return MACHINE_ID_PATTERN.test(value) && !/^(?:0+|f+)$/.test(value.replaceAll('-', ''))
}

async function readWindowsMachineGuid(): Promise<string | null> {
  try {
    const { HKEY, RegistryValueType, enumerateValuesSafe } = await import('registry-js')
    const entry = enumerateValuesSafe(HKEY.HKEY_LOCAL_MACHINE, 'SOFTWARE\\Microsoft\\Cryptography').find(
      (value) => value.name.toLowerCase() === 'machineguid' && value.type === RegistryValueType.REG_SZ
    )
    const normalized = typeof entry?.data === 'string' ? entry.data.trim().toLowerCase() : ''
    return isValidMachineId(normalized) ? normalized : null
  } catch {
    return null
  }
}

export async function getMachineCode(): Promise<string> {
  // Windows 7 lacks PowerShell 3+ CIM used by systeminformation.uuid(); read MachineGuid directly first.
  const windowsGuid = process.platform === 'win32' ? await readWindowsMachineGuid() : null
  const machineID = windowsGuid ?? (await uuid()).os.trim().toLowerCase()
  if (!isValidMachineId(machineID)) {
    throw new Error('A valid system machine ID is required for Cherry Cloud login')
  }

  // Domain separation avoids exposing the system-wide ID to the cloud.
  return createHmac('sha256', 'cherry-studio:cloud-machine-code:v1')
    .update(process.platform)
    .update('\0')
    .update(machineID.replaceAll('-', ''))
    .digest('base64url')
}
