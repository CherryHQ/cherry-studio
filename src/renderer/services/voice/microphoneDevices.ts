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
