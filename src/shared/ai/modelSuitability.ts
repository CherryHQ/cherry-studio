import { type LocalTranslationModelFacts, type TranslationDirection, translationLanguage } from './localTranslation'
import { VoiceModelSupport, type VoiceModelLookup } from './localVoice'
import { TranscriptionInputKind, TranscriptionOutputKind } from './voice'

export type UnsuitableReason =
  | Exclude<VoiceModelSupport, typeof VoiceModelSupport.Supported>
  /** Returns text only after a stretch of speech has ended. */
  | 'segment-only'
  | 'unsupported-language'
  /** The operating system decides, and the caller did not say which languages it offers. */
  | 'unknown-languages'
  /** The recogniser ends a stream before the session would be over. */
  | 'session-too-long'

export type ModelSuitability =
  | { readonly suitable: true }
  | { readonly suitable: false; readonly reasons: readonly [UnsuitableReason, ...UnsuitableReason[]] }

export interface TranscriptionNeeds {
  /** Text has to appear while the person is still speaking. */
  readonly live: boolean
  /** BCP 47 tags of every language that will be spoken. */
  readonly languages: readonly string[]
  /** Absent when nobody knows when a live session will end. */
  readonly sessionSeconds?: number
}

function suitability(reasons: readonly UnsuitableReason[]): ModelSuitability {
  const [first, ...rest] = reasons
  return first ? { suitable: false, reasons: [first, ...rest] } : { suitable: true }
}

/** `zh` covers `zh-CN`. The reverse holds for system recognisers, which offer regional variants only. */
function covers(supported: string, wanted: string): boolean {
  const [a, b] = [supported.toLowerCase(), wanted.toLowerCase()]
  return a === b || b.startsWith(`${a}-`) || a.startsWith(`${b}-`)
}

export function coversLanguages(supported: readonly string[], wanted: readonly string[]): boolean {
  return wanted.every((language) => supported.some((tag) => covers(tag, language)))
}

/**
 * Says whether a recogniser can do a job on this computer, with every reason that speaks against it.
 * It does not say whether the model is installed. `systemLanguages` are the locales a system recogniser offers.
 */
export function checkTranscriptionModel(
  { support, model }: VoiceModelLookup,
  needs: TranscriptionNeeds,
  systemLanguages?: readonly string[]
): ModelSuitability {
  if (!model?.transcription) return suitability([VoiceModelSupport.UnknownModel])
  const reasons: UnsuitableReason[] = support === VoiceModelSupport.Supported ? [] : [support]
  const { languages, streamLimitSeconds } = model.transcription
  if (needs.live) {
    const live = model.voiceCapabilities.transcription?.some(
      ({ input, output }) => input === TranscriptionInputKind.PcmStream && output === TranscriptionOutputKind.Revisions
    )
    if (!live) reasons.push('segment-only')
    else if (streamLimitSeconds !== undefined && (needs.sessionSeconds ?? Infinity) > streamLimitSeconds)
      reasons.push('session-too-long')
  }
  const known = languages === 'system' ? systemLanguages : languages
  if (!known) reasons.push('unknown-languages')
  else if (!coversLanguages(known, needs.languages)) reasons.push('unsupported-language')
  return suitability(reasons)
}

export type TranslationSuitability =
  /** `measured` is false when only the publisher vouches for this direction. */
  { readonly suitable: true; readonly measured: boolean } | Extract<ModelSuitability, { suitable: false }>

/** The same answer for one direction of a translation model. */
export function checkTranslationModel(
  { support, model }: { support: VoiceModelSupport; model: LocalTranslationModelFacts | null },
  direction: TranslationDirection
): TranslationSuitability {
  if (!model) return { suitable: false, reasons: [VoiceModelSupport.UnknownModel] }
  const reasons: UnsuitableReason[] = support === VoiceModelSupport.Supported ? [] : [support]
  const from = translationLanguage(model, direction.from)
  const to = translationLanguage(model, direction.to)
  if (!from || !to || from === to) reasons.push('unsupported-language')
  const result = suitability(reasons)
  if (!result.suitable) return result
  return { suitable: true, measured: model.measured.some((known) => known.from === from && known.to === to) }
}
