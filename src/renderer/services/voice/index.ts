export { VoiceDomainError, voiceService } from './VoiceService'
export { getDefaultVoiceLanguage } from './voiceLanguage'
export { voiceTargetManager } from './VoiceTargetManager'
export type { CapturedVoiceTarget, VoiceReplaceRange, VoiceTargetRegistration } from './VoiceTargetManager'
export { chunkReadableText, planReadableText } from './readableText'

export { dictationService } from './DictationService'
export type { DictationErrorCategory, DictationPhase } from './DictationService'
export { speechPlaybackService } from './SpeechPlaybackService'
export type { SpeechPlaybackSnapshot } from './SpeechPlaybackService'
export { readMessageAloud } from './messagePlayback'

export { readTextAloud } from './manualPlayback'

export { autoReadService } from './AutoReadService'

export { enumerateMicrophones, subscribeMicrophoneChanges } from './microphoneDevices'
export type { MicrophoneDevice } from './microphoneDevices'
