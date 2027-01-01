export { VoiceDomainError, voiceService } from './VoiceService'
export { getDefaultVoiceLanguage } from './voiceLanguage'
export { voiceTargetManager } from './VoiceTargetManager'
export type {
  CapturedVoiceTarget,
  VoiceReplaceRange,
  VoiceTargetInsertResult,
  VoiceTargetRegistration
} from './VoiceTargetManager'
export {
  chunkReadableText,
  normalizeReadableText,
  planReadableText,
  READABLE_TEXT_CHUNK_LIMIT,
  READABLE_TEXT_CONFIRMATION_THRESHOLD,
  SPEECH_ADAPTER_TEXT_LIMIT
} from './readableText'
export type { ReadableTextMode, ReadableTextPlan, ReadableTextTrigger } from './readableText'
export { DICTATION_RESTART_ERRORS, dictationService } from './DictationService'
export type { DictationErrorCategory, DictationPhase, DictationSnapshot } from './DictationService'
export { speechPlaybackService } from './SpeechPlaybackService'
export type {
  SpeechPlaybackPhase,
  SpeechPlaybackSnapshot,
  SpeechPlaybackSourceLabel,
  SpeechPlaybackStartInput,
  SpeechPlaybackStartResult
} from './SpeechPlaybackService'
export { readMessageAloud } from './messagePlayback'
export type { ReadMessageAloudInput } from './messagePlayback'
export { readTextAloud } from './manualPlayback'
export type { ReadTextAloudInput } from './manualPlayback'
export { autoReadService } from './AutoReadService'
export type { AutoReadCompletion, AutoReadResult } from './AutoReadService'

export {
  enumerateMicrophones,
  getSystemDefaultMicrophone,
  getSystemDefaultOutput,
  microphoneErrorReason,
  subscribeMicrophoneChanges
} from './microphoneDevices'
export type { MicrophoneDevice } from './microphoneDevices'
export {
  enumerateOutputDevices,
  resolveOutputDevice,
  subscribeOutputDevices,
  UNKNOWN_DEFAULT_OUTPUT
} from './outputDevices'
export type { OutputDevice } from './outputDevices'
export {
  answerSystemSoundCheck,
  checkSystemSound,
  deliveredFrames,
  isOwnSoundExcluded,
  openSystemSound
} from './systemSound'
