import { describe, expect, it } from 'vitest'

import { LOCAL_VOICE_MODELS, type VoiceModelLookup, VoiceModelSupport } from '../localVoice'
import { checkTranscriptionModel } from '../modelSuitability'
import { TranscriptionInputKind, TranscriptionOutputKind, type VoiceCapabilities } from '../voice'

const FINAL = { input: TranscriptionInputKind.Audio, output: TranscriptionOutputKind.Final } as const
const LIVE = { input: TranscriptionInputKind.PcmStream, output: TranscriptionOutputKind.Revisions } as const

function lookup(
  transcription: { languages: string[] | 'system'; streamLimitSeconds?: number },
  operations: NonNullable<VoiceCapabilities['transcription']> = [FINAL, LIVE],
  support: VoiceModelLookup['support'] = VoiceModelSupport.Supported
): VoiceModelLookup {
  return {
    support,
    model: {
      ...LOCAL_VOICE_MODELS[0],
      transcription,
      localeSelection: null,
      resourceOperations: [],
      voiceCapabilities: { transcription: operations }
    }
  } as VoiceModelLookup
}

describe('suitability of a recogniser', () => {
  it('accepts a live recogniser that knows every language', () => {
    expect(
      checkTranscriptionModel(lookup({ languages: ['zh', 'en'] }), { live: true, languages: ['zh', 'en'] })
    ).toEqual({ suitable: true })
  })

  it('names every reason, not only the first', () => {
    const model = lookup({ languages: ['zh'] }, [FINAL], VoiceModelSupport.UnsupportedArchitecture)
    expect(checkTranscriptionModel(model, { live: true, languages: ['zh', 'fr'] })).toEqual({
      suitable: false,
      reasons: [VoiceModelSupport.UnsupportedArchitecture, 'segment-only', 'unsupported-language']
    })
  })

  it('accepts a recogniser that needs whole segments when nobody waits for live text', () => {
    expect(checkTranscriptionModel(lookup({ languages: ['zh'] }, [FINAL]), { live: false, languages: ['zh'] })).toEqual(
      {
        suitable: true
      }
    )
  })

  it.each([
    [undefined, false],
    [301, false],
    [300, true]
  ])('compares a session of %s seconds with the stream limit', (sessionSeconds, suitable) => {
    const model = lookup({ languages: ['zh'], streamLimitSeconds: 300 })
    expect(checkTranscriptionModel(model, { live: true, languages: ['zh'], sessionSeconds })).toEqual(
      suitable ? { suitable } : { suitable, reasons: ['session-too-long'] }
    )
  })

  it.each([
    [['zh'], 'zh-CN', true],
    [['zh-CN', 'en-US'], 'en', true],
    [['zh-CN'], 'ZH-cn', true],
    [['zh-TW'], 'zh-CN', false],
    [['f'], 'fr', false]
  ])('with %j offered, %s is covered: %s', (languages, wanted, suitable) => {
    expect(checkTranscriptionModel(lookup({ languages }), { live: true, languages: [wanted] }).suitable).toBe(suitable)
  })

  it('does not guess what the operating system offers', () => {
    const needs = { live: true, languages: ['fr'] }
    const system = lookup({ languages: 'system' })
    expect(checkTranscriptionModel(system, needs)).toEqual({ suitable: false, reasons: ['unknown-languages'] })
    expect(checkTranscriptionModel(system, needs, ['fr-FR', 'en-US'])).toEqual({ suitable: true })
    expect(checkTranscriptionModel(system, needs, ['en-US'])).toEqual({
      suitable: false,
      reasons: ['unsupported-language']
    })
  })

  it('says that a model is unknown instead of failing', () => {
    expect(
      checkTranscriptionModel({ support: VoiceModelSupport.UnknownModel, model: null }, { live: true, languages: [] })
    ).toEqual({ suitable: false, reasons: [VoiceModelSupport.UnknownModel] })
  })
})
