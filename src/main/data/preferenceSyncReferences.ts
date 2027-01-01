import * as z from 'zod'

import { voiceLanguageTag } from '@shared/ai/localVoice'
import { PersistedLangCodeSchema, type WebSearchProviderId } from '@shared/data/preference/preferenceTypes'
import { BUILTIN_TRANSLATE_LANGUAGES } from '@shared/data/presets/translateLanguages'
import { WebSearchProviderIdSchema, WEB_SEARCH_PROVIDER_PRESET_MAP } from '@shared/data/presets/webSearchProviders'
import { UniqueModelIdSchema } from '@shared/data/types/model'

export const maxPortableModelIdLength = 238
export const portableModelReference = UniqueModelIdSchema.refine(
  (id) => id.length <= maxPortableModelIdLength
).nullable()
export const presetDefaultModelReference = z.strictObject({
  id: portableModelReference.unwrap(),
  presetModelId: z.string().min(1).max(192)
})
export type PresetDefaultModelReference = z.infer<typeof presetDefaultModelReference>
export const defaultModelReference = z.union([portableModelReference, presetDefaultModelReference])

const builtinTranslateCodes = new Set<string>(BUILTIN_TRANSLATE_LANGUAGES.map(({ langCode }) => langCode))
export const customTranslateCode = PersistedLangCodeSchema.refine((code) => !builtinTranslateCodes.has(code))
const translatePair = z
  .tuple([PersistedLangCodeSchema, PersistedLangCodeSchema])
  .refine(([left, right]) => left !== right)

export const translateActionPreferenceKeys = [
  'feature.translate.action.preferred_lang',
  'feature.translate.action.alter_lang'
] as const
export const translateActionPairKey = z.literal('feature.translate.action.language_pair')
export const syncTranslateActionPair = z.strictObject({ key: translateActionPairKey, value: translatePair })

const translateSelectionSchemas = [
  z.object({ key: z.literal('chat.input.translate.target_language'), value: PersistedLangCodeSchema }),
  z.object({ key: z.literal('feature.translate.mini_window.target_lang'), value: PersistedLangCodeSchema }),
  z.object({ key: z.literal('feature.translate.page.target_language'), value: PersistedLangCodeSchema }),
  z.object({
    key: z.literal('feature.translate.page.source_language'),
    value: z.union([z.literal('auto'), PersistedLangCodeSchema])
  }),
  z.object({ key: z.literal('feature.translate.page.bidirectional_pair'), value: translatePair })
] as const

export const translateSelectionKey = z.enum([
  ...translateSelectionSchemas.map((schema) => schema.shape.key.value),
  translateActionPairKey.value
])
export const storedTranslateSelectionKeys = [
  ...translateSelectionSchemas.map((schema) => schema.shape.key.value),
  ...translateActionPreferenceKeys
]

export function referencedCustomLanguageCodes(key: string, value: unknown): string[] {
  if (!translateSelectionKey.safeParse(key).success) return []
  return (Array.isArray(value) ? value : [value]).flatMap((code) => {
    const parsed = customTranslateCode.safeParse(code)
    return parsed.success ? [parsed.data] : []
  })
}

export type TranslateLanguageSyncKey = `translate_language/${string}`
export function translateLanguageEntityKey(code: string): TranslateLanguageSyncKey {
  return `translate_language/${code}`
}

export const translateLanguageSyncKey = z
  .templateLiteral(['translate_language/', z.string()])
  .refine((key) => customTranslateCode.safeParse(key.slice('translate_language/'.length)).success)
export const syncTranslateLanguage = z.strictObject({
  key: translateLanguageSyncKey,
  value: z.strictObject({ value: z.string().min(1).max(256), emoji: z.emoji().max(32) }).nullable()
})
export type SyncTranslateLanguage = z.infer<typeof syncTranslateLanguage>

export function isTranslateLanguageSyncRecord(record: { key: string }): record is SyncTranslateLanguage {
  return record.key.startsWith('translate_language/')
}

// New preset identities can be stored by devices with an older local catalog.
const searchProviderIdentity = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const searchProviderPreference = z.discriminatedUnion('key', [
  z.object({
    key: z.literal('chat.web_search.default_search_keywords_provider'),
    value: searchProviderIdentity
  }),
  z.object({
    key: z.literal('chat.web_search.default_fetch_urls_provider'),
    value: searchProviderIdentity
  })
])
export const searchProviderPreferenceKey = z.enum(
  searchProviderPreference.options.map((schema) => schema.shape.key.value)
)

export function isSearchProviderReference(
  record: SyncPreferenceReference
): record is z.infer<typeof searchProviderPreference> {
  return searchProviderPreferenceKey.safeParse(record.key).success
}

export function matchSearchProviderReference(
  record: z.infer<typeof searchProviderPreference>
): { providerId: WebSearchProviderId; capability: 'fetchUrls' | 'searchKeywords' } | undefined {
  const providerId = WebSearchProviderIdSchema.safeParse(record.value).data
  const capability = record.key === 'chat.web_search.default_fetch_urls_provider' ? 'fetchUrls' : 'searchKeywords'
  if (
    providerId &&
    WEB_SEARCH_PROVIDER_PRESET_MAP[providerId].capabilities.some(({ feature }) => feature === capability)
  ) {
    return { providerId, capability }
  }
  return undefined
}

export const voiceLanguageKeys = {
  recognition: 'feature.voice.recognition.language',
  speech: 'feature.voice.speech.language'
} as const
export const voiceSyncSettingKeys = {
  recognitionModel: 'feature.voice.recognition.model_id',
  speechModel: 'feature.voice.speech.model_id',
  speechVoice: 'feature.voice.speech.voice_id'
} as const
export const voiceLanguagePreferenceKey = z.enum(voiceLanguageKeys)
type VoiceLanguageKey = z.infer<typeof voiceLanguagePreferenceKey>
const voiceLanguage = z.union([z.literal(''), voiceLanguageTag])
const syncVoiceLanguage = z.discriminatedUnion('key', [
  z.object({ key: z.literal(voiceLanguageKeys.recognition), value: voiceLanguage }),
  z.object({ key: z.literal(voiceLanguageKeys.speech), value: voiceLanguage })
])
export type VoiceSyncSettings = Record<keyof typeof voiceSyncSettingKeys, unknown>
export type VoiceSyncLanguages = Partial<Record<VoiceLanguageKey, string>>
export type VoiceSyncAvailability = { settings: VoiceSyncSettings; languages: VoiceSyncLanguages }

export function isVoiceLanguageReference(record: { key: string }): record is z.infer<typeof syncVoiceLanguage> {
  return voiceLanguagePreferenceKey.safeParse(record.key).success
}

export const paintingProviderKey = z.literal('feature.paintings.default_provider')
const paintingProviderReference = z.object({
  key: paintingProviderKey,
  value: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/)
    .refine((id) => id !== 'ovms')
})

export const syncPreferenceReference = z.discriminatedUnion('key', [
  ...syncVoiceLanguage.options,
  ...searchProviderPreference.options,
  paintingProviderReference,
  z.object({ key: z.literal('chat.context_settings.compress.model_id'), value: portableModelReference }),
  z.object({ key: z.literal('feature.quick_assistant.assistant_id'), value: z.union([z.literal(''), z.uuidv4()]) }),
  ...translateSelectionSchemas
])
export const syncReference = z.discriminatedUnion('key', [...syncPreferenceReference.options, syncTranslateActionPair])
export type SyncPreferenceReference = z.infer<typeof syncReference>
export const preferenceReferenceKey = z.enum(syncReference.options.map((schema) => schema.shape.key.value))
