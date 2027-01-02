import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { VoiceDomainError } from '@renderer/services/voice'
import type { InterpretationMicrophoneTestSound } from '@shared/ai/interpretation'
import { interpretationErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { InterpretationCapture } from './InterpretationCapture'

const logger = loggerService.withContext('InterpretationMicrophoneTest')

/**
 * Opens the microphone the way a session does and says ten times a second how loud it is and what the speech detector
 * makes of it. Gain and sensitivity follow the preferences, also while it runs. Keeps no audio.
 *
 * Resolves when `signal` aborts or the main process ends the test, as when the screen locks. Rejects with a
 * `VoiceDomainError`: `busy`, `microphone_permission`, `microphone_unavailable` or `operation_failed`.
 */
export async function testInterpretationMicrophone(
  signal: AbortSignal,
  deviceId: string | null,
  onReady: () => void,
  onSound: (sound: InterpretationMicrophoneTestSound) => void
): Promise<void> {
  if (signal.aborted) return
  const { testId } = await ipcApi.request('ai.interpretation.microphone.begin_test').catch((error: unknown) => {
    throw new VoiceDomainError(beginErrorReason(error))
  })
  try {
    // A test of the system default moves along with it, like a session.
    while (!signal.aborted && (await listen(testId, signal, deviceId, onReady, onSound)) === 'default-changed');
  } finally {
    await ipcApi
      .request('ai.interpretation.microphone.finish_test', { testId })
      .catch((error: unknown) => logger.warn('Failed to finish the microphone test', error as Error))
  }
}

async function listen(
  testId: string,
  signal: AbortSignal,
  deviceId: string | null,
  onReady: () => void,
  onSound: (sound: InterpretationMicrophoneTestSound) => void
): Promise<'over' | 'default-changed'> {
  const { promise, resolve, reject } = Promise.withResolvers<'over' | 'default-changed'>()
  const capture = new InterpretationCapture(
    { captureId: testId, source: 'microphone', deviceId },
    async ({ startFrame, samples }) => {
      const sound = await ipcApi.request('ai.interpretation.microphone.write_test', { testId, startFrame, samples })
      if (!sound) resolve('over')
      else if (!signal.aborted) onSound(sound)
      return sound !== null
    },
    ({ type }) => {
      if (type === 'opened') onReady()
      else if (type === 'default-changed') resolve(type)
      else if (type === 'denied') reject(new VoiceDomainError('microphone_permission'))
      else if (type === 'unavailable') reject(new VoiceDomainError('microphone_unavailable'))
    }
  )
  const stop = () => resolve('over')
  signal.addEventListener('abort', stop, { once: true })
  try {
    void capture.start()
    return await promise
  } finally {
    signal.removeEventListener('abort', stop)
    await capture.close()
  }
}

function beginErrorReason(error: unknown) {
  const code = error instanceof IpcError ? error.code : undefined
  if (code === interpretationErrorCodes.busy) return 'busy'
  return code === interpretationErrorCodes.microphone_permission ? 'microphone_permission' : 'operation_failed'
}
