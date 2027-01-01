import { voiceService } from '@renderer/services/voice'
import type { InterpretationMicrophoneTestSound } from '@shared/ai/interpretation'

/**
 * Opens the microphone and says ten times a second how loud it is. Keeps no audio. Resolves when `signal` aborts.
 * Rejects with a `VoiceDomainError`.
 *
 * Without the speech detector of a session, `listening` is absent. #31676 brings the test that has it.
 */
export function testInterpretationMicrophone(
  signal: AbortSignal,
  deviceId: string | null,
  onReady: () => void,
  onSound: (sound: InterpretationMicrophoneTestSound) => void
): Promise<void> {
  return voiceService.testMicrophone(signal, deviceId, onReady, (percent) => onSound({ level: percent / 100 }))
}
