import { shell } from 'electron'

import { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'

/** macOS 14.2 is the first with the system's own way to record what other applications play. */
const MIN_MACOS = [14, 2] as const

export function isSystemSoundSupported(): boolean {
  if (process.platform === 'win32') return true
  if (process.platform !== 'darwin') return false
  const [major = 0, minor = 0] = (process.getSystemVersion?.() ?? '').split('.').map(Number)
  return major > MIN_MACOS[0] || (major === MIN_MACOS[0] && minor >= MIN_MACOS[1])
}

/** Only macOS asks people for it. */
export const asksForSystemSound = (): boolean => process.platform === 'darwin'

export async function openSystemSoundSettings(): Promise<void> {
  if (!asksForSystemSound()) throw new VoiceRuntimeError('unsupported')
  await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
}
