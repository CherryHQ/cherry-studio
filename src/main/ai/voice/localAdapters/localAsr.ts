import { application } from '@application'
import { UtilityProcessError } from '@main/core/utilityProcess/UtilityProcessError'
import { LOCAL_MODEL_STATUS_CACHE_KEY, type LocalModelBundleId } from '@shared/data/presets/localModel'

import type { LocalVoiceStatus } from '../voiceModelTypes'
import { checkAbort, VoiceRuntimeError } from '../VoiceRuntimeError'
import { inspectCanonicalWav } from './inspectCanonicalWav'
import { decodeVoiceRecording } from './recordingDecoder'

export function normalizeAsrFailure(error: unknown, signal?: AbortSignal): VoiceRuntimeError {
  if (signal?.aborted) return new VoiceRuntimeError('aborted')
  if (error instanceof VoiceRuntimeError) return error
  if (error instanceof UtilityProcessError && error.code === 'PROCESS_BLOCKED') return new VoiceRuntimeError('busy')
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ASR_MODEL_LOAD_FAILED')
    return new VoiceRuntimeError('model_load_failed')
  if (
    error instanceof UtilityProcessError &&
    typeof error.remote?.code === 'string' &&
    ['VOICE_AUDIO_INVALID', 'VOICE_AUDIO_UNSUPPORTED', 'VOICE_AUDIO_LIMIT'].includes(error.remote.code)
  )
    return new VoiceRuntimeError('invalid_audio')
  if (error instanceof UtilityProcessError && error.remote?.code === 'ASR_MODEL_LOAD_FAILED')
    return new VoiceRuntimeError('model_load_failed')
  if (
    error instanceof UtilityProcessError &&
    ['PROCESS_START_FAILED', 'PROCESS_EXITED', 'PROCESS_PROTOCOL_ERROR', 'PROCESS_CIRCUIT_OPEN'].includes(error.code)
  )
    return new VoiceRuntimeError('worker_crashed')
  return new VoiceRuntimeError('operation_failed')
}

export function getLocalAsrStatus(bundleId: LocalModelBundleId, signal?: AbortSignal): LocalVoiceStatus {
  checkAbort(signal)
  const { status } = application.get('LocalModelService').refreshStatus(bundleId)
  switch (status) {
    case 'not_downloaded':
      return { status: 'not_installed', reason: 'model_required' }
    case 'downloading':
      return {
        status: 'installing',
        reason: 'model_required',
        percent: application.get('CacheService').getShared(LOCAL_MODEL_STATUS_CACHE_KEY)?.[bundleId]?.percent ?? 0
      }
    case 'ready':
      return { status: 'ready' }
    case 'error':
      return { status: 'failed', reason: 'download_failed' }
    case 'unsupported':
      return { status: 'unsupported', reason: 'unsupported' }
  }
}

export async function requireLocalAsr(bundleId: LocalModelBundleId, signal?: AbortSignal): Promise<void> {
  const status = getLocalAsrStatus(bundleId, signal)
  if (status.status !== 'ready') throw new VoiceRuntimeError(status.reason ?? 'operation_failed')
}

/** Checks the kind of audio before any work. The returned function decodes it to 16 kHz samples. */
export function recordingReader(audio: unknown, mediaType: string) {
  if (!(audio instanceof Uint8Array)) throw new VoiceRuntimeError('invalid_audio')
  const isWebm = ['audio/webm', 'audio/webm;codecs=opus'].includes(mediaType)
  const wavMetadata = mediaType === 'audio/wav' ? inspectCanonicalWav(audio) : undefined
  if (!isWebm && !wavMetadata) throw new VoiceRuntimeError('invalid_audio')
  return async (signal?: AbortSignal) => {
    const wav = wavMetadata ? audio : (await decodeVoiceRecording(audio, signal)).wav
    const { dataOffset, dataBytes, durationSeconds } = wavMetadata ?? inspectCanonicalWav(wav)
    const view = new DataView(wav.buffer, wav.byteOffset + dataOffset, dataBytes)
    const samples = Float32Array.from({ length: dataBytes / 2 }, (_, index) => view.getInt16(index * 2, true) / 32768)
    checkAbort(signal)
    return { samples, durationSeconds }
  }
}
