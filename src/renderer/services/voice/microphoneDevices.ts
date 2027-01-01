import type { VoiceErrorReason } from '@shared/ipc/errors/voice'

export interface MicrophoneDevice {
  readonly deviceId: string
  readonly label: string
}

export async function enumerateMicrophones(): Promise<readonly MicrophoneDevice[]> {
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices
    .filter((device) => device.kind === 'audioinput' && device.deviceId && device.deviceId !== 'default')
    .map(({ deviceId, label }) => ({ deviceId, label }))
}

/** Returns the microphone currently chosen as the system default, resolving its physical entry when available. */
export const getSystemDefaultMicrophone = (): Promise<MicrophoneDevice | null> => getSystemDefault('audioinput')

/** The loudspeakers or headphones that the system plays on. */
export const getSystemDefaultOutput = (): Promise<MicrophoneDevice | null> => getSystemDefault('audiooutput')

async function getSystemDefault(kind: MediaDeviceKind): Promise<MicrophoneDevice | null> {
  const devices = await navigator.mediaDevices.enumerateDevices()
  const candidates = devices.filter((device) => device.kind === kind)
  const fallbackDefault = candidates.find((device) => device.deviceId === 'default')
  if (fallbackDefault) {
    if (fallbackDefault.groupId) {
      const matched = candidates.find(
        (device) =>
          device.groupId === fallbackDefault.groupId &&
          device.deviceId !== 'default' &&
          device.deviceId !== 'communications'
      )
      if (matched) return { deviceId: matched.deviceId, label: matched.label || fallbackDefault.label }
    }
    return { deviceId: fallbackDefault.deviceId, label: fallbackDefault.label }
  }
  const first = candidates.find((device) => device.deviceId)
  return first ? { deviceId: first.deviceId, label: first.label } : null
}

export function subscribeMicrophoneChanges(onChange: () => void): () => void {
  navigator.mediaDevices.addEventListener('devicechange', onChange)
  return () => navigator.mediaDevices.removeEventListener('devicechange', onChange)
}

export function microphoneErrorReason(error: unknown): VoiceErrorReason {
  if (error instanceof DOMException) {
    if (['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(error.name))
      return 'microphone_permission'
    if (
      error.name === 'NotFoundError' ||
      (error.name === 'OverconstrainedError' && 'constraint' in error && error.constraint === 'deviceId')
    )
      return 'microphone_unavailable'
    if (error.name === 'NotReadableError') return 'microphone_unreadable'
  }
  return 'recording_failed'
}
