import type { VoiceErrorReason } from '@shared/ipc/errors/voice'

export interface MicrophoneDevice {
  readonly deviceId: string
  readonly label: string
}

async function enumerateAudioDevices(kind: 'audioinput' | 'audiooutput') {
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices
    .filter((device) => device.kind === kind && device.deviceId && device.deviceId !== 'default')
    .map(({ deviceId, label }) => ({ deviceId, label }))
}

export async function enumerateAudioDeviceGroups(): Promise<{
  readonly microphones: readonly MicrophoneDevice[]
  readonly outputs: readonly MicrophoneDevice[]
}> {
  const devices = await navigator.mediaDevices.enumerateDevices()
  const microphones: MicrophoneDevice[] = []
  const outputs: MicrophoneDevice[] = []
  for (const device of devices) {
    if (!device.deviceId || device.deviceId === 'default') continue
    if (device.kind === 'audioinput') microphones.push({ deviceId: device.deviceId, label: device.label })
    else if (device.kind === 'audiooutput') outputs.push({ deviceId: device.deviceId, label: device.label })
  }
  return { microphones, outputs }
}

export function enumerateMicrophones(): Promise<readonly MicrophoneDevice[]> {
  return enumerateAudioDevices('audioinput')
}

export function enumerateAudioOutputs() {
  return enumerateAudioDevices('audiooutput')
}

export function subscribeMicrophoneChanges(onChange: () => void): () => void {
  const { mediaDevices } = navigator
  mediaDevices.addEventListener('devicechange', onChange)
  return () => mediaDevices.removeEventListener('devicechange', onChange)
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
