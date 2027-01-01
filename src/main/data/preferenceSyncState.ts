import { createHash } from 'node:crypto'

import { eq, inArray } from 'drizzle-orm'
import { isEqual } from 'es-toolkit/compat'
import * as z from 'zod'

import { officialSyncTargetSchema } from '@shared/data/preference/officialSyncSchemas'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import {
  mergeProviderOrder,
  providerOrderSchema,
  providerOrderSyncKey
} from '@shared/data/preference/providerOrderSync'
import { selfHostedSyncTargetSchema, syncUploadHoldSchema } from '@shared/data/preference/selfHostedSyncSchemas'
import { sidebarSyncKey, syncSidebarApps } from '@shared/data/preference/sidebarShortcutSync'
import { AssistantGenerationFieldsSchema } from '@shared/data/types/assistant'
import { GroupIdSchema, GroupNameSchema } from '@shared/data/types/group'
import {
  createUniqueModelId,
  ENDPOINT_TYPE,
  MODALITY,
  MODEL_CAPABILITY,
  objectValues,
  ParameterSupportDbSchema,
  parseUniqueModelId,
  UniqueModelIdSchema
} from '@shared/data/types/model'
import {
  PromptBindingTargetTypeSchema,
  PromptContentSchema,
  PromptIdSchema,
  PromptOrderSyncKeySchema,
  PromptTitleSchema,
  PromptVisibilitySchema
} from '@shared/data/types/prompt'
import { type PreferenceSyncConflict, preferenceSyncConflictSchema } from '@shared/ipc/schemas/preferenceSync'
import { languageEnglishNameMap } from '@shared/utils/languages'

import { appStateTable } from './db/schemas/appState'
import type { DbOrTx } from './db/types'
import { preferenceChoiceSchemas } from './preferenceSyncChoices'
import {
  composerSyncKey,
  presentationPreferenceSchemas,
  syncComposerShortcuts,
  type SyncComposerShortcuts
} from './preferenceSyncPresentation'
import {
  defaultModelReference,
  paintingProviderKey,
  isTranslateLanguageSyncRecord,
  maxPortableModelIdLength,
  portableModelReference as modelReference,
  preferenceReferenceKey,
  presetDefaultModelReference,
  referencedCustomLanguageCodes,
  searchProviderPreferenceKey,
  syncPreferenceReference,
  syncReference,
  type SyncPreferenceReference,
  type SyncTranslateLanguage,
  syncTranslateActionPair,
  syncTranslateLanguage,
  translateActionPairKey,
  translateLanguageSyncKey,
  translateSelectionKey,
  voiceLanguagePreferenceKey
} from './preferenceSyncReferences'

export const preferenceSyncStateKey = 'sync.preferences.v1'
const stateKey = preferenceSyncStateKey
const mappedStateKey = 'sync.preferences.with-definition-aliases.v1'
const mappedProfileLegacyHold = 'definition-aliases-require-upgrade'
const providerMappedStateKey = 'sync.preferences.with-provider-aliases.v1'
const providerMappedProfileLegacyHold = 'provider-aliases-require-upgrade'
const deferredModelRestoreKey = 'sync.deferred-model-restores.v1'
const defaultModelKey = z.enum([
  'chat.default_model_id',
  'feature.quick_assistant.model_id',
  'feature.translate.model_id',
  'feature.paintings.default_model_id'
])

const extendedBooleanPreferenceKey = z.enum([
  'agent.input.suggestions.enabled',
  'app.spell_check.enabled',
  'chat.code.collapsible',
  'chat.code.editor.autocompletion',
  'chat.code.editor.fold_gutter',
  'chat.code.editor.highlight_active_line',
  'chat.code.editor.keymap',
  'chat.code.fancy_block',
  'chat.code.wrappable',
  'chat.context_settings.compress.enabled',
  'chat.context_settings.enabled',
  'chat.message.math.single_dollar',
  'chat.message.render_as_markdown',
  'chat.message.scroll_to_bottom_on_send',
  'chat.message.thought.auto_collapse',
  'chat.message.user_content.default_expanded',
  'data.export.markdown.exclude_citations',
  'data.export.markdown.force_dollar_math',
  'data.export.markdown.show_model_name',
  'data.export.markdown.standardize_citations',
  'data.export.markdown.use_topic_naming_for_message_title',
  'data.export.menus.docx',
  'data.export.menus.image',
  'data.export.menus.joplin',
  'data.export.menus.markdown',
  'data.export.menus.markdown_reason',
  'data.export.menus.notion',
  'data.export.menus.obsidian',
  'data.export.menus.plain_text',
  'data.export.menus.siyuan',
  'data.export.menus.yuque',
  'feature.agent.file_pane.indent_guides',
  'feature.agent.file_pane.scroll_past_end',
  'feature.agent.file_pane.show_whitespace',
  'feature.agent.file_pane.tab_indent',
  'feature.agent.file_pane.word_wrap',
  'feature.agent.terminal.cursor_blink',
  'feature.notes.full_width',
  'feature.notes.line_breaks',
  'feature.notes.show_tab_status',
  'feature.notes.show_table_of_contents',
  'feature.notes.show_workspace',
  'feature.translate.enable_temperature',
  'feature.translate.enable_top_p',
  'feature.translate.page.bidirectional_enabled',
  'feature.translate.page.enable_markdown',
  'feature.translate.page.scroll_sync',
  'topic.naming.enabled'
])
const languagePreferenceKey = z.literal('app.language')
const extendedPreferenceKey = z.union([languagePreferenceKey, extendedBooleanPreferenceKey])
const preferenceChoiceKey = z.enum(preferenceChoiceSchemas.map((schema) => schema.shape.key.value))

const presentationPreferenceKey = z.enum(presentationPreferenceSchemas.map((schema) => schema.shape.key.value))
const localOnlyPreferenceKey = z.union([
  preferenceChoiceKey,
  preferenceReferenceKey,
  presentationPreferenceKey,
  composerSyncKey
])

export function getPreferenceSchemaVersion(
  key: string,
  value?: unknown
): 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 15 | 16 | 17 {
  if (promptOrderKey.safeParse(key).success) return 17
  if (modelSettingKey.safeParse(key).success) return 16
  if (isAssistantGenerationKey(key)) return 15
  if (key === providerOrderSyncKey.value) return 13
  if (key === sidebarSyncKey.value) return 12
  if (key === paintingProviderKey.value) return 11
  if (translateLanguageSyncKey.safeParse(key).success || referencedCustomLanguageCodes(key, value).length) return 10
  if (voiceLanguagePreferenceKey.safeParse(key).success) return 9
  if (isDefaultModelKey(key) && presetDefaultModelReference.safeParse(value).success) return 8
  if (searchProviderPreferenceKey.safeParse(key).success) return 7
  if (key === translateActionPairKey.value) return 6
  if (key === composerSyncKey.value || presentationPreferenceKey.safeParse(key).success) return 5
  if (preferenceReferenceKey.safeParse(key).success) return 4
  if (preferenceChoiceKey.safeParse(key).success) return 3
  return extendedPreferenceKey.safeParse(key).success ? 2 : 1
}

const legacySyncPreference = z.discriminatedUnion('key', [
  z.object({ key: z.literal('chat.default_model_id'), value: defaultModelReference }),
  z.object({ key: z.literal('feature.quick_assistant.model_id'), value: defaultModelReference }),
  z.object({ key: z.literal('feature.translate.model_id'), value: defaultModelReference }),
  z.object({ key: z.literal('feature.paintings.default_model_id'), value: defaultModelReference }),
  z.object({ key: z.literal('chat.code.show_line_numbers'), value: z.boolean() }),
  z.object({ key: z.literal('chat.input.show_estimated_tokens'), value: z.boolean() }),
  z.object({ key: z.literal('chat.message.show_divider'), value: z.boolean() }),
  z.object({ key: z.literal('chat.message.show_outline'), value: z.boolean() }),
  z.object({ key: z.literal('chat.web_search.compression.cutoff_limit'), value: z.number().int().positive() }),
  z.object({ key: z.literal('chat.web_search.compression.method'), value: z.enum(['none', 'cutoff']) }),
  z.object({ key: z.literal('chat.web_search.max_results'), value: z.number().int().min(1).max(100) }),
  z.object({ key: z.literal('topic.tab.show'), value: z.boolean() }),
  z.object({ key: z.literal('ui.tabs.connected'), value: z.boolean() }),
  z.object({ key: z.literal('ui.theme_mode'), value: z.enum(ThemeMode) }),
  z.object({ key: z.literal('ui.navbar.position'), value: z.enum(['left', 'top']) })
])

export const syncPreference = z.discriminatedUnion('key', [
  ...legacySyncPreference.options,
  ...preferenceChoiceSchemas,
  ...presentationPreferenceSchemas,
  ...syncPreferenceReference.options,
  syncSidebarApps,
  z.object({
    key: languagePreferenceKey,
    value: z
      .custom<keyof typeof languageEnglishNameMap>(
        (value) => typeof value === 'string' && Object.hasOwn(languageEnglishNameMap, value)
      )
      .nullable()
  }),
  z.object({ key: extendedBooleanPreferenceKey, value: z.boolean() })
])

export const syncPreferenceRecord = z.union([syncPreference, syncComposerShortcuts, syncTranslateActionPair])
export type SyncPreferenceRecord = z.infer<typeof syncPreferenceRecord>
export type SyncPreference = z.infer<typeof syncPreference>

export function isSyncComposerShortcuts(record: SyncRecord): record is SyncComposerShortcuts {
  return record.key === composerSyncKey.value
}
type DefaultModelKey = z.infer<typeof defaultModelKey>
export type SyncDefaultModel = Extract<SyncPreference, { key: DefaultModelKey }>

export function isDefaultModelKey(key: string): key is DefaultModelKey {
  return defaultModelKey.safeParse(key).success
}

export function isSyncPreferenceReference(record: SyncRecord): record is SyncPreferenceReference {
  return preferenceReferenceKey.safeParse(record.key).success
}

export function isSyncDefaultModel(preference: SyncRecord): preference is SyncDefaultModel {
  return isDefaultModelKey(preference.key)
}

const providerKey = z.templateLiteral(['provider/', z.uuid()])
export const syncProvider = z.strictObject({
  key: providerKey,
  value: z.strictObject({ name: z.string().min(1).max(256) })
})

export type SyncProvider = z.infer<typeof syncProvider>
export const syncProviderOrder = z.strictObject({ key: providerOrderSyncKey, value: providerOrderSchema })
export type SyncProviderOrder = z.infer<typeof syncProviderOrder>

const providerEndpointType = z.enum(objectValues(ENDPOINT_TYPE))
const providerEndpointKey = z.templateLiteral(['provider_endpoint/', z.uuid(), '/', providerEndpointType])
export const portableProviderUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    // Cherry Studio gives a lone trailing # meaning when formatting an API host.
    const address = value.replace(/#$/, '')
    if (!/^https?:\/\//i.test(address) || /[\s?#\\]/.test(address)) return false
    const url = URL.parse(address)
    return Boolean(url?.hostname && !url.username && !url.password)
  })
export const syncProviderEndpoint = z.strictObject({ key: providerEndpointKey, value: portableProviderUrl.nullable() })
export type SyncProviderEndpoint = z.infer<typeof syncProviderEndpoint>

export function providerEndpointIdentity(key: SyncProviderEndpoint['key']) {
  const [, providerId, endpoint] = key.split('/')
  return { providerId, endpoint: providerEndpointType.parse(endpoint) }
}
const providerDefaultEndpointKey = z.templateLiteral(['provider_setting/', z.uuid(), '/default-endpoint'])
const providerEnabledKey = z.templateLiteral(['provider_setting/', z.uuid(), '/enabled'])
const providerSettingKey = z.union([providerDefaultEndpointKey, providerEnabledKey])
export const syncProviderSetting = z.union([
  z.strictObject({ key: providerDefaultEndpointKey, value: providerEndpointType.nullable() }),
  z.strictObject({ key: providerEnabledKey, value: z.boolean() })
])
export type SyncProviderSetting = z.infer<typeof syncProviderSetting>

export function providerSettingId(key: SyncProviderSetting['key']): string {
  return key.split('/')[1]
}
const modelKey = z
  .templateLiteral(['model/', z.uuid(), '::', z.string()])
  .refine((key) => key.length <= 'model/'.length + maxPortableModelIdLength)
const modelEndpointSettingKey = z.templateLiteral(['model_setting/', z.uuid(), '::', z.string(), '/endpoints'])
const modelEnabledSettingKey = z.templateLiteral(['model_setting/', z.uuid(), '::', z.string(), '/enabled'])
const modelSettingKey = z
  .union([modelEndpointSettingKey, modelEnabledSettingKey])
  .refine((key) => modelKey.safeParse(`model/${modelSettingId(key)}`).success)
const modelEndpoints = z
  .array(providerEndpointType)
  .max(objectValues(ENDPOINT_TYPE).length)
  .refine((endpoints) => new Set(endpoints).size === endpoints.length)
export const syncModelSetting = z
  .union([
    z.strictObject({ key: modelEndpointSettingKey, value: modelEndpoints.nullable() }),
    z.strictObject({ key: modelEnabledSettingKey, value: z.boolean() })
  ])
  .refine(({ key }) => modelSettingKey.safeParse(key).success)
export type SyncModelSetting = z.infer<typeof syncModelSetting>

export function modelSettingId(key: string) {
  return key.slice('model_setting/'.length, key.lastIndexOf('/'))
}

export function isModelSettingSyncRecord(record: SyncRecord): record is SyncModelSetting {
  return record.key.startsWith('model_setting/')
}

const modelLimit = z.number().int().positive().nullable()
const modelModalities = z
  .array(z.enum(objectValues(MODALITY)))
  .max(objectValues(MODALITY).length)
  .nullable()
export const syncModelConfiguration = z.strictObject({
  description: z.string().max(2048).nullable().optional(),
  group: z.string().max(256).nullable().optional(),
  input: z.strictObject({ modalities: modelModalities, explicit: z.boolean() }).optional(),
  outputModalities: modelModalities.optional(),
  parameters: ParameterSupportDbSchema.nullable().optional(),
  isHidden: z.boolean().optional()
})
export const syncModel = z.strictObject({
  key: modelKey.refine((key) => UniqueModelIdSchema.safeParse(key.slice('model/'.length)).success),
  value: z.strictObject({
    name: z.string().max(256),
    capabilities: z.array(z.enum(Object.values(MODEL_CAPABILITY))).max(Object.values(MODEL_CAPABILITY).length),
    supportsStreaming: z.boolean(),
    contextWindow: modelLimit,
    maxInputTokens: modelLimit,
    maxOutputTokens: modelLimit,
    configuration: syncModelConfiguration.optional()
  })
})

export type SyncModel = z.infer<typeof syncModel>

export const syncLifecycleAction = z.enum(['delete', 'restore', 'purge'])
export type SyncLifecycleAction = z.infer<typeof syncLifecycleAction>
export const syncProviderLifecycle = z
  .strictObject({
    key: providerKey,
    value: z.null(),
    action: syncLifecycleAction,
    restoreRevision: z.number().int().positive().optional()
  })
  .refine(({ action, restoreRevision }) =>
    action === 'restore' ? restoreRevision !== undefined : restoreRevision === undefined
  )
export type SyncProviderLifecycle = z.infer<typeof syncProviderLifecycle>
const portableModelKey = modelKey.refine((key) => UniqueModelIdSchema.safeParse(key.slice('model/'.length)).success)
export const syncModelLifecycle = z
  .strictObject({
    key: portableModelKey,
    value: z.null(),
    action: syncLifecycleAction,
    restoreRevision: z.number().int().positive().optional()
  })
  .refine(({ action, restoreRevision }) =>
    action === 'restore' ? restoreRevision !== undefined : restoreRevision === undefined
  )
export type SyncModelLifecycle = z.infer<typeof syncModelLifecycle>

const presetModelKey = z
  .templateLiteral(['preset_model/', z.string(), '/', z.string(), '::', z.string()])
  .refine((key) => key.length <= 480)
export const presetModelOverrides = z.strictObject({
  name: syncModel.shape.value.shape.name.nullable().optional(),
  description: syncModelConfiguration.shape.description,
  group: syncModelConfiguration.shape.group,
  capabilities: syncModel.shape.value.shape.capabilities.nullable().optional(),
  inputModalities: modelModalities.optional(),
  outputModalities: modelModalities.optional(),
  supportsStreaming: z.boolean().nullable().optional(),
  contextWindow: modelLimit.optional(),
  maxInputTokens: modelLimit.optional(),
  maxOutputTokens: modelLimit.optional(),
  parameters: syncModelConfiguration.shape.parameters,
  isHidden: z.boolean().optional()
})
export const syncPresetModel = z
  .strictObject({
    key: presetModelKey,
    value: z.strictObject({
      presetModelId: z.string().min(1).max(180),
      overrides: presetModelOverrides.refine((overrides) => Object.keys(overrides).length > 0)
    })
  })
  .refine(({ key, value }) => {
    const prefix = `preset_model/${encodeURIComponent(value.presetModelId)}/`
    return key.startsWith(prefix) && UniqueModelIdSchema.safeParse(key.slice(prefix.length)).success
  })
export type SyncPresetModel = z.infer<typeof syncPresetModel>

export function presetModelSyncId(record: SyncPresetModel): string {
  return record.key.slice(record.key.indexOf('/', 'preset_model/'.length) + 1)
}

export function overlayPresetModelOverrides(older: SyncPresetModel, newer: SyncPresetModel): SyncPresetModel {
  return {
    ...newer,
    value: { ...newer.value, overrides: { ...older.value.overrides, ...newer.value.overrides } }
  }
}

const agentKey = z.templateLiteral(['agent/', z.uuid()])
const agentDefinition = z.strictObject({
  type: z.enum(['claude-code', 'pi-durable']),
  name: z.string().min(1),
  description: z.string(),
  instructions: z.string(),
  model: modelReference
})
export const syncAgent = z
  .strictObject({ key: agentKey, value: agentDefinition })
  .refine(({ key, value }) => Buffer.byteLength(JSON.stringify({ id: key, value })) <= 64 * 1024 - 28)

export type SyncAgent = z.infer<typeof syncAgent>
const assistantKey = z.templateLiteral(['assistant/', z.uuidv4()])
const assistantDefinition = z.strictObject({
  name: z.string().refine((name) => name.trim().length > 0),
  description: z.string(),
  emoji: z.emoji().optional(),
  prompt: z.string(),
  modelId: modelReference,
  groupId: GroupIdSchema.nullable().optional()
})
export const syncAssistant = z
  .strictObject({ key: assistantKey, value: assistantDefinition })
  .refine(({ key, value }) => Buffer.byteLength(JSON.stringify({ id: key, value })) <= 64 * 1024 - 28)

export type SyncAssistant = z.infer<typeof syncAssistant>
const assistantGenerationKey = z.templateLiteral(['assistant_generation/', z.uuidv4()])
export const syncAssistantGeneration = z.strictObject({
  key: assistantGenerationKey,
  value: AssistantGenerationFieldsSchema.refine((value) => Object.keys(value).length > 0)
})
export type SyncAssistantGeneration = z.infer<typeof syncAssistantGeneration>

function isAssistantGenerationKey(key: string): key is SyncAssistantGeneration['key'] {
  return key.startsWith('assistant_generation/')
}

export function isAssistantGenerationSyncRecord(record: SyncRecord): record is SyncAssistantGeneration {
  return isAssistantGenerationKey(record.key)
}

export function assistantGenerationId(key: SyncAssistantGeneration['key']): string {
  return key.slice('assistant_generation/'.length)
}

const promptKey = z.templateLiteral(['prompt/', z.uuid()])
const promptDraft = z.strictObject({
  key: promptKey,
  value: z.strictObject({ title: z.string(), content: z.string(), visibility: PromptVisibilitySchema })
})
export const syncPrompt = promptDraft
  .refine(
    ({ value }) =>
      PromptTitleSchema.safeParse(value.title).success && PromptContentSchema.safeParse(value.content).success
  )
  .refine(({ key, value }) => Buffer.byteLength(JSON.stringify({ id: key, value })) <= 64 * 1024 - 28)

export type SyncPrompt = z.infer<typeof promptDraft>
export const PROMPT_LIFECYCLE_SCHEMA_VERSION = 18
export const PROMPT_PURGE_SCHEMA_VERSION = 19
export const syncPromptLifecycle = z.discriminatedUnion('action', [
  z.strictObject({ key: promptKey, action: z.literal('delete'), value: z.null() }),
  z.strictObject({ key: promptKey, action: z.literal('purge'), value: z.null() }),
  z
    .strictObject({
      key: promptKey,
      action: z.literal('restore'),
      restoreRevision: z.number().int().positive(),
      value: promptDraft.shape.value
    })
    .refine(({ key, value }) => syncPrompt.safeParse({ key, value }).success)
])
export type SyncPromptLifecycle = z.infer<typeof syncPromptLifecycle>
const promptBindingKey = z.templateLiteral([
  'prompt_binding/',
  z.uuid(),
  '/',
  PromptBindingTargetTypeSchema,
  '/',
  z.uuid()
])
export const syncPromptBinding = z
  .strictObject({
    key: promptBindingKey,
    value: z
      .strictObject({
        prompt_id: z.uuid(),
        target_type: PromptBindingTargetTypeSchema,
        target_id: z.uuid(),
        order_key: z.string().min(1).max(128)
      })
      .nullable()
  })
  .refine(
    ({ key, value }) =>
      value === null || key === `prompt_binding/${value.prompt_id}/${value.target_type}/${value.target_id}`
  )

export type SyncPromptBinding = z.infer<typeof syncPromptBinding>
const promptOrderKey = PromptOrderSyncKeySchema
const promptOrderIds = z
  .array(PromptIdSchema)
  .max(1600)
  .refine((ids) => new Set(ids).size === ids.length)
export const syncPromptOrder = z.strictObject({ key: promptOrderKey, value: promptOrderIds })
export type SyncPromptOrder = z.infer<typeof syncPromptOrder>

const groupKey = z.templateLiteral(['group/', GroupIdSchema])
const assistantGroupDefinition = z.strictObject({ entityType: z.literal('assistant'), name: GroupNameSchema.max(128) })
export const syncGroup = z.strictObject({
  key: groupKey,
  value: assistantGroupDefinition
    .extend({
      deleted: z.literal(true).optional(),
      restoreRevision: z.number().int().positive().optional()
    })
    .refine(({ deleted, restoreRevision }) => !(deleted && restoreRevision))
})
export type SyncGroup = z.infer<typeof syncGroup>
const assistantGroupOrderKey = z.literal('group_order/assistant')
// A UUID list of this size fits in one 64 KiB L1 record with envelope overhead.
const assistantGroupOrder = z
  .array(GroupIdSchema)
  .max(1600)
  .refine((ids) => new Set(ids).size === ids.length)
export const syncGroupOrder = z.strictObject({ key: assistantGroupOrderKey, value: assistantGroupOrder })
export type SyncGroupOrder = z.infer<typeof syncGroupOrder>
export type SyncRecord =
  | SyncPreferenceRecord
  | SyncTranslateLanguage
  | SyncProvider
  | SyncProviderLifecycle
  | SyncProviderOrder
  | SyncProviderEndpoint
  | SyncProviderSetting
  | SyncModel
  | SyncModelLifecycle
  | SyncModelSetting
  | SyncPresetModel
  | SyncAgent
  | SyncAssistant
  | SyncAssistantGeneration
  | SyncPrompt
  | SyncPromptLifecycle
  | SyncPromptBinding
  | SyncPromptOrder
  | SyncGroup
  | SyncGroupOrder

export function isProviderSyncRecord(record: SyncRecord): record is SyncProvider {
  return record.key.startsWith('provider/') && record.value !== null && !('action' in record)
}

export function isProviderLifecycleSyncRecord(record: SyncRecord): record is SyncProviderLifecycle {
  return record.key.startsWith('provider/') && 'action' in record
}

export function isProviderKeySyncRecord(record: SyncRecord): boolean {
  return record.key.startsWith('provider/')
}

export function isProviderSyncOrderRecord(record: SyncRecord): record is SyncProviderOrder {
  return record.key === providerOrderSyncKey.value
}

export function isProviderEndpointSyncRecord(record: SyncRecord): record is SyncProviderEndpoint {
  return record.key.startsWith('provider_endpoint/')
}

export function isProviderSettingSyncRecord(record: SyncRecord): record is SyncProviderSetting {
  return record.key.startsWith('provider_setting/')
}

export function isModelSyncRecord(record: SyncRecord): record is SyncModel {
  return record.key.startsWith('model/') && record.value !== null && !('action' in record)
}

export function isModelLifecycleSyncRecord(record: SyncRecord): record is SyncModelLifecycle {
  return record.key.startsWith('model/') && 'action' in record
}

export function isModelKeySyncRecord(record: SyncRecord): boolean {
  return record.key.startsWith('model/')
}

export function isPresetModelSyncRecord(record: SyncRecord): record is SyncPresetModel {
  return record.key.startsWith('preset_model/')
}

export function isAgentSyncRecord(record: SyncRecord): record is SyncAgent {
  return record.key.startsWith('agent/')
}

export function isAssistantSyncRecord(record: SyncRecord): record is SyncAssistant {
  return record.key.startsWith('assistant/')
}

export function isPromptSyncRecord(record: SyncRecord): record is SyncPrompt {
  return record.key.startsWith('prompt/') && !('action' in record)
}

export function isPromptLifecycleSyncRecord(record: SyncRecord): record is SyncPromptLifecycle {
  return record.key.startsWith('prompt/') && 'action' in record
}

export function isPromptBindingSyncRecord(record: SyncRecord): record is SyncPromptBinding {
  return record.key.startsWith('prompt_binding/')
}

export function isPromptOrderSyncRecord(record: SyncRecord): record is SyncPromptOrder {
  return record.key.startsWith('prompt_order/')
}

export function isGroupSyncRecord(record: SyncRecord): record is SyncGroup {
  return record.key.startsWith('group/')
}

export function isGroupOrderSyncRecord(record: SyncRecord): record is SyncGroupOrder {
  return record.key === assistantGroupOrderKey.value
}

export function getGroupSyncAction({ value }: SyncGroup): 'delete' | 'restore' | undefined {
  if (value.deleted) return 'delete'
  if (value.restoreRevision !== undefined) return 'restore'
  return undefined
}

export function getSyncPromptBindingIdentity(key: SyncPromptBinding['key']) {
  const [, promptId, targetType, targetId] = key.split('/')
  return { promptId, targetType: PromptBindingTargetTypeSchema.parse(targetType), targetId }
}

const preferenceSyncKey = z.union([
  z.enum(legacySyncPreference.options.map((option) => option.shape.key.value)),
  extendedPreferenceKey,
  preferenceChoiceKey,
  preferenceReferenceKey,
  presentationPreferenceKey,
  composerSyncKey,
  sidebarSyncKey
])
const syncKey = z.union([
  preferenceSyncKey,
  translateLanguageSyncKey,
  providerKey,
  providerOrderSyncKey,
  providerEndpointKey,
  providerSettingKey,
  modelKey,
  modelSettingKey,
  presetModelKey,
  agentKey,
  assistantKey,
  assistantGenerationKey,
  promptKey,
  promptBindingKey,
  promptOrderKey,
  groupKey,
  assistantGroupOrderKey
])
export const syncRecord = z.union([
  syncPreferenceRecord,
  syncTranslateLanguage,
  syncProvider,
  syncProviderLifecycle,
  syncProviderOrder,
  syncProviderEndpoint,
  syncProviderSetting,
  syncModel,
  syncModelLifecycle,
  syncModelSetting,
  syncPresetModel,
  syncAgent,
  syncAssistant,
  syncAssistantGeneration,
  syncPrompt,
  syncPromptLifecycle,
  syncPromptBinding,
  syncPromptOrder,
  syncGroup,
  syncGroupOrder
])
const conflictRecord = z.union([syncRecord, promptDraft])
const pendingEdit = z.object({
  preference: syncRecord,
  baseRevision: z.number().int().nonnegative(),
  recovered: z.literal(true).optional()
})
const frozenEdit = pendingEdit.extend({ operationId: z.string().uuid(), body: z.string() })
const stateSchema = z.object({
  binding: z.string(),
  selfHostedCapture: z.literal(true).optional(),
  officialCaptureAccountId: z.uuid().optional(),
  officialAccountConflict: z.literal(true).optional(),
  backupRestore: z
    .strictObject({
      recoveryId: z.uuid().optional(),
      journalRecoveryId: z.uuid().optional(),
      pendingPromptArchives: z.array(z.uuid()).optional(),
      pendingPromptPurges: z.array(z.uuid()).optional()
    })
    .optional(),
  cursor: z.number().int().nonnegative(),
  checkpoint: z.string(),
  uploadHold: syncUploadHoldSchema.optional(),
  revisions: z.partialRecord(syncKey, z.number().int().positive()),
  pending: z.partialRecord(syncKey, pendingEdit),
  frozen: frozenEdit.nullable(),
  conflicts: z.partialRecord(
    syncKey,
    z.object({
      local: conflictRecord,
      remote: syncRecord,
      providerMembers: z.array(z.uuid()).optional(),
      generationBase: AssistantGenerationFieldsSchema.optional()
    })
  ),
  unassociatedPreferences: z.partialRecord(preferenceSyncKey, syncPreferenceRecord).default({}),
  deferredReferences: z.partialRecord(preferenceReferenceKey, syncReference).default({}),
  localOnlyChoices: z
    .partialRecord(localOnlyPreferenceKey, z.object({ remote: syncPreferenceRecord.optional() }))
    .default({}),
  providers: z.partialRecord(providerKey, z.enum(['linked', 'importing', 'removed'])).default({}),
  providersAtSchema14: z.partialRecord(providerKey, z.literal(true)).default({}),
  providerOrder: z.union([providerOrderSchema, z.tuple([])]).default([]),
  providerEndpointReviews: z
    .partialRecord(
      providerEndpointKey,
      z.object({ value: portableProviderUrl.nullable(), revision: z.number().int().positive() })
    )
    .default({}),
  providerSettingReviews: z
    .partialRecord(providerSettingKey, z.object({ record: syncProviderSetting, revision: z.number().int().positive() }))
    .default({}),
  models: z.partialRecord(modelKey, z.enum(['linked', 'importing', 'removed'])).default({}),
  modelsAtSchema2: z.partialRecord(modelKey, z.literal(true)).default({}),
  modelSettingReviews: z.partialRecord(modelSettingKey, syncModelSetting).default({}),
  modelsAtSchema14: z.partialRecord(modelKey, z.literal(true)).default({}),
  deferredModels: z.partialRecord(modelKey, syncModel).default({}),
  deferredPresetModels: z.partialRecord(presetModelKey, syncPresetModel).default({}),
  linkedPresetModelFields: z.partialRecord(presetModelKey, z.array(presetModelOverrides.keyof())).default({}),
  defaultsAtSchema8: z.partialRecord(defaultModelKey, z.literal(true)).default({}),
  translateSelectionsAtSchema10: z.partialRecord(translateSelectionKey, z.literal(true)).default({}),
  translateLanguages: z.partialRecord(translateLanguageSyncKey, z.enum(['linked', 'importing', 'removed'])).default({}),
  heldTranslateLanguages: z.partialRecord(translateLanguageSyncKey, syncTranslateLanguage).default({}),
  deferredDefaults: z
    .partialRecord(defaultModelKey, z.object({ key: defaultModelKey, value: defaultModelReference }))
    .default({}),
  agentDefinitions: z
    .partialRecord(agentKey, z.object({ status: z.enum(['linked', 'importing', 'blocked']), value: agentDefinition }))
    .default({}),
  definitionAliases: z.partialRecord(z.union([agentKey, assistantKey]), z.uuid()).default({}),
  providerAliases: z.partialRecord(z.uuid(), z.uuid()).default({}),
  assistantDefinitions: z
    .partialRecord(
      assistantKey,
      z.object({ status: z.enum(['linked', 'importing', 'blocked']), value: assistantDefinition })
    )
    .default({}),
  assistantGeneration: z.partialRecord(assistantGenerationKey, AssistantGenerationFieldsSchema).default({}),
  prompts: z.partialRecord(promptKey, z.enum(['linked', 'importing', 'blocked', 'removed'])).default({}),
  deletedPrompts: z.partialRecord(promptKey, z.number().int().positive()).default({}),
  purgedPrompts: z.partialRecord(promptKey, z.number().int().positive()).default({}),
  promptsAtSchema18: z.partialRecord(promptKey, z.literal(true)).default({}),
  promptRestoreBases: z.partialRecord(promptKey, syncPrompt).default({}),
  localOnlyPrompts: z.partialRecord(promptKey, promptDraft).default({}),
  linkedPromptBindings: z
    .partialRecord(promptBindingKey, z.union([z.literal(true), z.literal('importing')]))
    .default({}),
  localPromptBindings: z.partialRecord(promptBindingKey, z.literal(true)).default({}),
  confirmedPromptBindings: z.partialRecord(promptBindingKey, z.boolean()).default({}),
  deferredPromptBindings: z.partialRecord(promptBindingKey, syncPromptBinding).default({}),
  promptOrders: z.partialRecord(promptOrderKey, syncPromptOrder).default({}),
  assistantGroups: z
    .partialRecord(
      groupKey,
      z.object({
        status: z.enum(['linked', 'importing', 'blocked', 'removed']),
        value: assistantGroupDefinition
      })
    )
    .default({}),
  deletedAssistantGroups: z.partialRecord(groupKey, z.number().int().positive()).default({}),
  deletedProviders: z.partialRecord(providerKey, z.number().int().positive()).default({}),
  purgedProviders: z.partialRecord(providerKey, z.number().int().positive()).default({}),
  needsRebindProviders: z.partialRecord(providerKey, z.literal(true)).default({}),
  deletedModels: z.partialRecord(modelKey, z.number().int().positive()).default({}),
  purgedModels: z.partialRecord(modelKey, z.number().int().positive()).default({}),
  needsRebindModels: z.partialRecord(modelKey, z.literal(true)).default({}),
  restoreFollowUps: z.partialRecord(syncKey, syncRecord).default({}),
  purgeFollowUps: z.partialRecord(syncKey, z.literal(true)).default({}),
  deferredAssistantGroups: z.partialRecord(assistantKey, GroupIdSchema.nullable()).default({}),
  assistantGroupOrder: assistantGroupOrder.default([])
})

const heldProviderModelKey = 'sync.provider-model-holds.v1'
const heldProviderModelSchema = z.object({
  heldProviders: z.partialRecord(providerKey, syncProvider).default({}),
  heldModels: z.partialRecord(modelKey, syncModel).default({})
})
const deferredBatchKey = 'sync.preference-deferred-batches.v1'
const epochStateKey = 'sync.preference-epoch.v1'
const epochStateSchema = z.object({ binding: z.string(), epoch: z.number().int().min(2) })
const deferredBatchSchema = z.object({ binding: z.string(), deferredBatches: z.partialRecord(syncKey, frozenEdit) })
const lifecycleStateKey = 'sync.provider-model-lifecycle.v1'
const lifecycleStateSchema = z.object({
  binding: z.string(),
  providersAtSchema14: z.partialRecord(providerKey, z.literal(true)).default({}),
  modelsAtSchema14: z.partialRecord(modelKey, z.literal(true)).default({}),
  deletedProviders: z.partialRecord(providerKey, z.number().int().positive()).default({}),
  purgedProviders: z.partialRecord(providerKey, z.number().int().positive()).default({}),
  needsRebindProviders: z.partialRecord(providerKey, z.literal(true)).default({}),
  deletedModels: z.partialRecord(modelKey, z.number().int().positive()).default({}),
  purgedModels: z.partialRecord(modelKey, z.number().int().positive()).default({}),
  needsRebindModels: z.partialRecord(modelKey, z.literal(true)).default({}),
  restoreFollowUps: z.partialRecord(syncKey, syncRecord).default({}),
  purgeFollowUps: z.partialRecord(syncKey, z.literal(true)).default({})
})
const deferredModelRestoreSchema = z.strictObject({
  binding: z.string(),
  restores: z.partialRecord(portableModelKey, z.number().int().positive())
})
const providerOrderStateKey = 'sync.provider-order.v1'
const providerOrderPendingSchema = pendingEdit.extend({ preference: syncProviderOrder })
const providerOrderFrozenSchema = frozenEdit.extend({ preference: syncProviderOrder })
const providerOrderConflictSchema = z.object({
  local: syncProviderOrder,
  remote: syncProviderOrder,
  providerMembers: z.array(z.uuid()).optional()
})
const providerOrderStateSchema = z.object({
  binding: z.string(),
  revision: z.number().int().positive().optional(),
  pending: providerOrderPendingSchema.optional(),
  frozen: providerOrderFrozenSchema.optional(),
  conflict: providerOrderConflictSchema.optional(),
  deferred: providerOrderFrozenSchema.optional(),
  providerOrder: providerOrderSchema.optional()
})
const assistantGenerationStateKey = 'sync.assistant-generation.v1'
const assistantGenerationStateSchema = z.object({
  binding: z.string(),
  revisions: z.partialRecord(assistantGenerationKey, z.number().int().positive()),
  values: z.partialRecord(assistantGenerationKey, AssistantGenerationFieldsSchema),
  pending: z.partialRecord(assistantGenerationKey, pendingEdit.extend({ preference: syncAssistantGeneration })),
  frozen: frozenEdit.extend({ preference: syncAssistantGeneration }).optional(),
  deferred: z.partialRecord(assistantGenerationKey, frozenEdit.extend({ preference: syncAssistantGeneration })),
  conflicts: z.partialRecord(
    assistantGenerationKey,
    z.object({
      local: syncAssistantGeneration,
      remote: syncAssistantGeneration,
      generationBase: AssistantGenerationFieldsSchema.optional()
    })
  )
})
const modelSettingStateKey = 'sync.model-settings.v1'
const modelSettingStateSchema = z.object({
  binding: z.string(),
  revisions: z.partialRecord(modelSettingKey, z.number().int().positive()),
  reviews: z.partialRecord(modelSettingKey, syncModelSetting),
  pending: z.partialRecord(modelSettingKey, pendingEdit.extend({ preference: syncModelSetting })),
  frozen: frozenEdit.extend({ preference: syncModelSetting }).optional(),
  deferred: z.partialRecord(modelSettingKey, frozenEdit.extend({ preference: syncModelSetting })),
  conflicts: z.partialRecord(modelSettingKey, z.object({ local: syncModelSetting, remote: syncModelSetting }))
})
const promptOrderStateKey = 'sync.prompt-order.v1'
const promptLifecycleStateKey = 'sync.prompt-lifecycle.v1'
const promptLifecycleStateSchema = z.object({
  binding: z.string(),
  deleted: stateSchema.shape.deletedPrompts,
  purged: stateSchema.shape.purgedPrompts,
  upgraded: stateSchema.shape.promptsAtSchema18,
  restoreBases: stateSchema.shape.promptRestoreBases,
  pending: z.partialRecord(promptKey, pendingEdit.extend({ preference: syncPromptLifecycle })),
  frozen: frozenEdit.extend({ preference: syncPromptLifecycle }).optional(),
  deferred: z.partialRecord(promptKey, frozenEdit.extend({ preference: syncPromptLifecycle }))
})
const promptOrderStateSchema = z.object({
  binding: z.string(),
  revisions: z.partialRecord(promptOrderKey, z.number().int().positive()),
  orders: z.partialRecord(promptOrderKey, syncPromptOrder),
  pending: z.partialRecord(promptOrderKey, pendingEdit.extend({ preference: syncPromptOrder })),
  frozen: frozenEdit.extend({ preference: syncPromptOrder }).optional(),
  deferred: z.partialRecord(promptOrderKey, frozenEdit.extend({ preference: syncPromptOrder })),
  conflicts: z.partialRecord(promptOrderKey, z.object({ local: syncPromptOrder, remote: syncPromptOrder }))
})

export const syncRecoverySchema = z.strictObject({
  version: z.literal(1),
  epoch: z.number().int().min(2).optional(),
  target: z.discriminatedUnion('mode', [
    officialSyncTargetSchema,
    selfHostedSyncTargetSchema.extend({ mode: z.literal('self-hosted') })
  ]),
  ...stateSchema.pick({
    cursor: true,
    checkpoint: true,
    revisions: true,
    pending: true,
    frozen: true,
    conflicts: true,
    localOnlyPrompts: true,
    deletedPrompts: true,
    purgedPrompts: true,
    promptsAtSchema18: true,
    providersAtSchema14: true,
    modelsAtSchema14: true,
    deletedProviders: true,
    purgedProviders: true,
    needsRebindProviders: true,
    deletedModels: true,
    purgedModels: true,
    needsRebindModels: true,
    restoreFollowUps: true,
    purgeFollowUps: true
  }).shape,
  deferredBatches: deferredBatchSchema.shape.deferredBatches,
  heldEntities: z.array(z.string().regex(/^[a-f0-9]{64}$/)).optional()
})
export type SyncRecovery = z.infer<typeof syncRecoverySchema>
const heldPullIndexKey = 'sync.preference-held-pull-index.v1'
const epochHeldPullIndexKey = 'sync.preference-held-pull-index.v2'
const heldPullKey = ({ first, epoch }: HeldPreferenceSyncBatchRef) =>
  epoch === undefined ? `sync.preference-held-pull.v1.${first}` : `sync.preference-held-pull.v2.${epoch}.${first}`
const heldPullBatchSchema = z.object({
  first: z.number().int().positive(),
  epoch: z.number().int().min(2).optional(),
  entities: z.array(z.string()).min(1).max(32),
  modelVersion: z.number().int().positive(),
  preferenceVersion: z.number().int().positive()
})
const heldPullIndexSchema = z.object({ binding: z.string(), batches: z.array(heldPullBatchSchema) })
const heldOperation = z.looseObject({
  seq: z.number().int().positive(),
  entity: z.string(),
  kind: z.string(),
  action: z.string().optional(),
  schemaVersion: z.number().int().positive().optional()
})
const captureBindingSchema = stateSchema.pick({
  binding: true,
  selfHostedCapture: true,
  officialCaptureAccountId: true,
  officialAccountConflict: true,
  backupRestore: true
})

export type HeldPreferenceSyncBatch = z.infer<typeof heldPullBatchSchema>
export type HeldPreferenceSyncBatchRef = Pick<HeldPreferenceSyncBatch, 'first' | 'epoch'>
export type PreferenceSyncState = z.infer<typeof stateSchema> &
  z.infer<typeof heldProviderModelSchema> &
  Pick<z.infer<typeof deferredBatchSchema>, 'deferredBatches'> & {
    heldPullBatches: HeldPreferenceSyncBatch[]
    deferredModelRestores: z.infer<typeof deferredModelRestoreSchema>['restores']
    epoch: number
  }

export function getSyncDefinitionLocalId(state: PreferenceSyncState, type: 'agent' | 'assistant', wireId: string) {
  return state.definitionAliases[`${type}/${wireId}`] ?? wireId
}

export function getSyncProviderLocalId(state: Pick<PreferenceSyncState, 'providerAliases'>, wireId: string): string {
  return Object.hasOwn(state.providerAliases, wireId) ? state.providerAliases[wireId]! : wireId
}

export function getSyncProviderWireId(state: PreferenceSyncState, id: string): string | undefined {
  if (Object.hasOwn(state.providerAliases, id)) return
  return Object.entries(state.providerAliases).find(([, alias]) => alias === id)?.[0] ?? id
}

export function getSyncModelLocalId(state: Pick<PreferenceSyncState, 'providerAliases'>, wireId: string) {
  const { providerId, modelId } = parseUniqueModelId(UniqueModelIdSchema.parse(wireId))
  return createUniqueModelId(getSyncProviderLocalId(state, providerId), modelId)
}

export function getSyncModelWireId(state: PreferenceSyncState, id: string) {
  const local = UniqueModelIdSchema.safeParse(id)
  if (!local.success) return
  const { providerId, modelId } = parseUniqueModelId(local.data)
  const wireProviderId = getSyncProviderWireId(state, providerId)
  return wireProviderId ? createUniqueModelId(wireProviderId, modelId) : undefined
}

export function getSyncDefinitionWireId(state: PreferenceSyncState, type: 'agent' | 'assistant', localId: string) {
  if (state.definitionAliases[`${type}/${localId}`]) return undefined
  for (const [key, alias] of Object.entries(state.definitionAliases)) {
    if (alias === localId && key.startsWith(type + '/')) return key.slice(type.length + 1)
  }
  return localId
}

export function definitionCollisionToken(
  state: PreferenceSyncState,
  key: SyncAgent['key'] | SyncAssistant['key'],
  updatedAt: number
): string | undefined {
  if (state.definitionAliases[key] || !state.revisions[key] || state.conflicts[key]) return
  const [type, id] = key.split('/')
  const related = (record: SyncRecord) => {
    if (record.key === key) return true
    if (isPromptBindingSyncRecord(record)) {
      const target = getSyncPromptBindingIdentity(record.key)
      return target.targetType === type && target.targetId === id
    }
    if (isPromptOrderSyncRecord(record)) return record.key === `prompt_order/${type}/${id}`
    return (
      type === 'assistant' &&
      (record.key === `assistant_generation/${id}` ||
        (record.key === 'feature.quick_assistant.assistant_id' && record.value === id))
    )
  }
  if (
    [state.frozen, ...Object.values(state.pending), ...Object.values(state.deferredBatches)].some(
      (edit) => edit && related(edit.preference)
    )
  )
    return
  return createHash('sha256')
    .update(JSON.stringify([state.binding, key, state.revisions[key], updatedAt]))
    .digest('hex')
}

export function getSyncPromptTargetStatus(
  state: PreferenceSyncState,
  targetType: ReturnType<typeof getSyncPromptBindingIdentity>['targetType'],
  targetId: string
) {
  return targetType === 'assistant'
    ? state.assistantDefinitions[`assistant/${targetId}`]?.status
    : state.agentDefinitions[`agent/${targetId}`]?.status
}

export function isSyncPromptBindingBlocked(state: PreferenceSyncState, key: SyncPromptBinding['key']): boolean {
  const { promptId, targetId, targetType } = getSyncPromptBindingIdentity(key)
  return (
    state.prompts[`prompt/${promptId}`] === 'blocked' ||
    getSyncPromptTargetStatus(state, targetType, targetId) === 'blocked'
  )
}

export function isDeferredModelReady(state: PreferenceSyncState, record: SyncModel): boolean {
  const { providerId } = parseUniqueModelId(UniqueModelIdSchema.parse(record.key.slice('model/'.length)))
  const key = `provider/${providerId}` as const
  const provider = state.providers[key]
  return (
    provider === 'removed' ||
    state.models[record.key] === 'removed' ||
    !!state.purgedProviders[key] ||
    !!state.purgedModels[record.key] ||
    (provider === 'linked' &&
      !state.deletedProviders[key] &&
      !state.deletedModels[record.key] &&
      !state.conflicts[record.key])
  )
}

export function isDeferredModelRestoreReady(state: PreferenceSyncState, key: SyncModel['key']): boolean {
  const { providerId } = parseUniqueModelId(UniqueModelIdSchema.parse(key.slice('model/'.length)))
  const provider = `provider/${providerId}` as const
  const restoreRevision = state.deferredModelRestores[key]
  return (
    restoreRevision !== undefined &&
    (state.revisions[key] ?? 0) > restoreRevision &&
    state.providers[provider] === 'linked' &&
    !state.deletedProviders[provider] &&
    !state.purgedProviders[provider] &&
    state.models[key] !== 'removed' &&
    !state.deletedModels[key] &&
    !state.purgedModels[key] &&
    !state.conflicts[key]
  )
}

export type PreferenceSyncChange = {
  operationId: string
  revision: number
  preference: SyncRecord
  schemaVersion?: number
}

export function readPreferenceSyncCaptureBinding(db: DbOrTx) {
  const rows = db
    .select({ key: appStateTable.key, value: appStateTable.value })
    .from(appStateTable)
    .where(inArray(appStateTable.key, [stateKey, mappedStateKey, providerMappedStateKey]))
    .all()
  const record = selectSyncJournal(rows)
  return captureBindingSchema.safeParse(record?.value).data
}

function selectSyncJournal<T extends { key: string; value: unknown }>(rows: T[]) {
  const providerMapped = rows.find(({ key }) => key === providerMappedStateKey)
  if (providerMapped) return providerMapped
  const legacy = rows.find(({ key }) => key === stateKey)
  const mapped = rows.find(({ key }) => key === mappedStateKey)
  if (captureBindingSchema.safeParse((mapped ?? legacy)?.value).data?.binding === providerMappedProfileLegacyHold)
    throw new Error('Preference sync Provider-mapped profile journal is missing')
  if (mapped) return mapped
  if (captureBindingSchema.safeParse(legacy?.value).data?.binding === mappedProfileLegacyHold)
    throw new Error('Preference sync mapped profile journal is missing')
  return legacy
}

export function readPreferenceSyncState(db: DbOrTx, binding: string): PreferenceSyncState {
  const rows = db
    .select({ key: appStateTable.key, value: appStateTable.value })
    .from(appStateTable)
    .where(
      inArray(appStateTable.key, [
        stateKey,
        mappedStateKey,
        providerMappedStateKey,
        deferredModelRestoreKey,
        heldProviderModelKey,
        deferredBatchKey,
        providerOrderStateKey,
        assistantGenerationStateKey,
        modelSettingStateKey,
        promptOrderStateKey,
        promptLifecycleStateKey,
        lifecycleStateKey,
        epochStateKey,
        heldPullIndexKey,
        epochHeldPullIndexKey
      ])
    )
    .all()
  const row = selectSyncJournal(rows)
  const restoreRow = rows.find((entry) => entry.key === deferredModelRestoreKey)
  const modelRestores = restoreRow && deferredModelRestoreSchema.parse(restoreRow.value)
  const deferred = rows.find((entry) => entry.key === deferredBatchKey)
  const batches = deferred && deferredBatchSchema.parse(deferred.value)
  const orderRow = rows.find((entry) => entry.key === providerOrderStateKey)
  const providerOrderState = orderRow && providerOrderStateSchema.parse(orderRow.value)
  const generationRow = rows.find((entry) => entry.key === assistantGenerationStateKey)
  const generation = generationRow && assistantGenerationStateSchema.parse(generationRow.value)
  const settingsRow = rows.find((entry) => entry.key === modelSettingStateKey)
  const settings = settingsRow && modelSettingStateSchema.parse(settingsRow.value)
  const promptOrderRow = rows.find((entry) => entry.key === promptOrderStateKey)
  const promptOrder = promptOrderRow && promptOrderStateSchema.parse(promptOrderRow.value)
  const promptLifecycleRow = rows.find((entry) => entry.key === promptLifecycleStateKey)
  const promptLifecycle = promptLifecycleRow && promptLifecycleStateSchema.parse(promptLifecycleRow.value)
  const legacyHeld = rows.find((entry) => entry.key === heldPullIndexKey)
  const epochHeld = rows.find((entry) => entry.key === epochHeldPullIndexKey)
  const held = epochHeld ?? legacyHeld
  const heldPull = held && heldPullIndexSchema.parse(held.value)
  const lifecycleRow = rows.find((entry) => entry.key === lifecycleStateKey)
  const lifecycle = lifecycleRow && lifecycleStateSchema.parse(lifecycleRow.value)
  const epochRow = rows.find((entry) => entry.key === epochStateKey)
  const transport = epochRow && epochStateSchema.parse(epochRow.value)
  if (epochHeld && (!transport || legacyHeld)) throw new Error('Preference sync retained history index is ambiguous')
  if (
    [
      batches,
      providerOrderState,
      generation,
      settings,
      promptOrder,
      promptLifecycle,
      heldPull,
      lifecycle,
      transport,
      modelRestores
    ].some((index) => index && (!row || index.binding !== binding))
  )
    throw new Error('Preference sync profile binding changed')
  if (!row)
    return {
      binding,
      epoch: 1,
      cursor: 0,
      checkpoint: '',
      revisions: {},
      pending: {},
      frozen: null,
      deferredBatches: {},
      heldPullBatches: [],
      conflicts: {},
      unassociatedPreferences: {},
      localOnlyChoices: {},
      deferredReferences: {},
      providers: {},
      providersAtSchema14: {},
      providerOrder: [],
      heldProviders: {},
      providerEndpointReviews: {},
      providerSettingReviews: {},
      models: {},
      heldModels: {},
      modelsAtSchema2: {},
      modelSettingReviews: {},
      modelsAtSchema14: {},
      deferredModels: {},
      deferredModelRestores: {},
      deferredPresetModels: {},
      linkedPresetModelFields: {},
      defaultsAtSchema8: {},
      translateSelectionsAtSchema10: {},
      translateLanguages: {},
      heldTranslateLanguages: {},
      deferredDefaults: {},
      agentDefinitions: {},
      assistantDefinitions: {},
      definitionAliases: {},
      providerAliases: {},
      assistantGeneration: {},
      prompts: {},
      deletedPrompts: {},
      purgedPrompts: {},
      promptsAtSchema18: {},
      promptRestoreBases: {},
      localOnlyPrompts: {},
      linkedPromptBindings: {},
      localPromptBindings: {},
      confirmedPromptBindings: {},
      deferredPromptBindings: {},
      promptOrders: {},
      assistantGroups: {},
      deletedAssistantGroups: {},
      deletedProviders: {},
      purgedProviders: {},
      needsRebindProviders: {},
      deletedModels: {},
      purgedModels: {},
      needsRebindModels: {},
      restoreFollowUps: {},
      purgeFollowUps: {},
      deferredAssistantGroups: {},
      assistantGroupOrder: []
    }

  const state = stateSchema.parse(row.value)
  if (state.binding !== binding) throw new Error('Preference sync profile binding changed')
  const deferredBatches = batches?.deferredBatches ?? {}
  if (providerOrderState) {
    const key = providerOrderSyncKey.value
    delete state.revisions[key]
    delete state.pending[key]
    delete state.conflicts[key]
    delete deferredBatches[key]
    if (state.frozen?.preference.key === key) state.frozen = null
    if (providerOrderState.revision) state.revisions[key] = providerOrderState.revision
    if (providerOrderState.pending) state.pending[key] = providerOrderState.pending
    if (providerOrderState.frozen) {
      if (state.frozen) deferredBatches[state.frozen.preference.key] = state.frozen
      state.frozen = providerOrderState.frozen
    }
    if (providerOrderState.conflict) state.conflicts[key] = providerOrderState.conflict
    if (providerOrderState.deferred) deferredBatches[key] = providerOrderState.deferred
    state.providerOrder = providerOrderState.providerOrder ?? []
  }
  if (generation) {
    Object.assign(state.revisions, generation.revisions)
    Object.assign(state.pending, generation.pending)
    Object.assign(state.conflicts, generation.conflicts)
    Object.assign(deferredBatches, generation.deferred)
    state.assistantGeneration = generation.values
    if (generation.frozen) {
      if (state.frozen) deferredBatches[state.frozen.preference.key] = state.frozen
      state.frozen = generation.frozen
    }
  }
  if (settings) {
    Object.assign(state.revisions, settings.revisions)
    Object.assign(state.pending, settings.pending)
    Object.assign(state.conflicts, settings.conflicts)
    Object.assign(deferredBatches, settings.deferred)
    state.modelSettingReviews = settings.reviews
    if (settings.frozen) {
      if (state.frozen) deferredBatches[state.frozen.preference.key] = state.frozen
      state.frozen = settings.frozen
    }
  }
  if (promptOrder) {
    Object.assign(state.revisions, promptOrder.revisions)
    Object.assign(state.pending, promptOrder.pending)
    Object.assign(state.conflicts, promptOrder.conflicts)
    Object.assign(deferredBatches, promptOrder.deferred)
    state.promptOrders = promptOrder.orders
    if (promptOrder.frozen) {
      if (state.frozen) deferredBatches[state.frozen.preference.key] = state.frozen
      state.frozen = promptOrder.frozen
    }
  }
  if (promptLifecycle) {
    state.deletedPrompts = promptLifecycle.deleted
    state.purgedPrompts = promptLifecycle.purged
    state.promptsAtSchema18 = promptLifecycle.upgraded
    state.promptRestoreBases = promptLifecycle.restoreBases
    Object.assign(state.pending, promptLifecycle.pending)
    Object.assign(deferredBatches, promptLifecycle.deferred)
    if (promptLifecycle.frozen) {
      if (state.frozen) deferredBatches[state.frozen.preference.key] = state.frozen
      state.frozen = promptLifecycle.frozen
    }
  }
  if (state.frozen && deferredBatches[state.frozen.preference.key])
    throw new Error('Preference sync has two frozen batches for the same record')
  const holds = heldProviderModelSchema.parse(rows.find((entry) => entry.key === heldProviderModelKey)?.value ?? {})
  const deferredModelRestores = modelRestores?.restores ?? {}
  for (const key of Object.keys(deferredModelRestores) as SyncModel['key'][]) {
    const { providerId } = parseUniqueModelId(UniqueModelIdSchema.parse(key.slice('model/'.length)))
    // Earlier readers can apply a later deletion without rewriting this sidecar.
    if (
      (lifecycle?.deletedModels ?? state.deletedModels)[key] ||
      (lifecycle?.purgedModels ?? state.purgedModels)[key] ||
      (lifecycle?.purgedProviders ?? state.purgedProviders)[`provider/${providerId}`]
    )
      delete deferredModelRestores[key]
  }
  if (lifecycle) {
    const {
      providersAtSchema14,
      modelsAtSchema14,
      deletedProviders,
      purgedProviders,
      needsRebindProviders,
      deletedModels,
      purgedModels,
      needsRebindModels,
      restoreFollowUps,
      purgeFollowUps
    } = lifecycle
    return {
      ...state,
      epoch: transport?.epoch ?? 1,
      ...holds,
      providersAtSchema14,
      modelsAtSchema14,
      deletedProviders,
      purgedProviders,
      needsRebindProviders,
      deletedModels,
      purgedModels,
      needsRebindModels,
      restoreFollowUps,
      purgeFollowUps,
      deferredBatches,
      deferredModelRestores,
      heldPullBatches: heldPull?.batches ?? []
    }
  }
  return {
    ...state,
    ...holds,
    epoch: transport?.epoch ?? 1,
    deferredBatches,
    deferredModelRestores,
    heldPullBatches: heldPull?.batches ?? []
  }
}

export function findFrozenSyncEdit(state: PreferenceSyncState, key: string) {
  if (state.frozen?.preference.key === key) return state.frozen
  const validated = syncKey.safeParse(key)
  return validated.success ? state.deferredBatches[validated.data] : undefined
}

function clearFrozenSyncEdit(state: PreferenceSyncState, key: SyncRecord['key']): void {
  if (state.frozen?.preference.key === key) state.frozen = null
  delete state.deferredBatches[key]
}

export function getPreferenceSyncWorkCounts(state: PreferenceSyncState) {
  const pending = new Set([...Object.keys(state.pending), ...Object.keys(state.deferredBatches)])
  if (state.frozen) pending.add(state.frozen.preference.key)
  const conflicts = new Set(
    [state.conflicts, state.heldProviders, state.heldModels, state.heldTranslateLanguages].flatMap(Object.keys)
  )
  for (const definitions of [state.assistantDefinitions, state.agentDefinitions]) {
    for (const [key, definition] of Object.entries(definitions)) {
      if (definition?.status === 'blocked') conflicts.add(key)
    }
  }
  const deferred = [
    state.deferredDefaults,
    state.deferredReferences,
    state.deferredModels,
    state.deferredModelRestores,
    state.deferredPresetModels,
    state.deferredPromptBindings,
    state.deferredAssistantGroups,
    state.providerEndpointReviews,
    state.providerSettingReviews,
    state.modelSettingReviews
  ].flatMap(Object.keys)
  const held = new Set(state.heldPullBatches.flatMap(({ entities }) => entities))
  return {
    pendingConfirmationCount: pending.size,
    pendingApplicationCount:
      new Set(deferred.filter((key) => !conflicts.has(key) && !state.deletedModels[key as SyncModel['key']])).size +
      held.size,
    retainedConflictCount: conflicts.size
  }
}

export function reviewPreferenceSyncConflict(
  state: PreferenceSyncState,
  key: PreferenceSyncConflict['key']
): PreferenceSyncConflict | undefined {
  const conflict = state.conflicts[key]
  const revision = state.revisions[key]
  if (!conflict || !revision || state.pending[key] || findFrozenSyncEdit(state, key)) return
  if (conflict.local.key !== key || conflict.remote.key !== key) return
  const local = conflict.local.value
  const remote = conflict.remote.value
  const providerMembers = isProviderSyncOrderRecord(conflict.local)
    ? [...(conflict.providerMembers ?? [])].sort()
    : undefined
  const version = createHash('sha256')
    .update(JSON.stringify([state.binding, key, revision, local, remote, providerMembers]))
    .digest('hex')
  return preferenceSyncConflictSchema.safeParse({ key, version, local, remote }).data
}

export function writePreferenceSyncState(db: DbOrTx, state: PreferenceSyncState): void {
  const {
    epoch,
    heldProviders,
    heldModels,
    deferredBatches,
    deferredModelRestores,
    heldPullBatches,
    providerOrder: providerOrderValue,
    assistantGeneration,
    modelSettingReviews,
    promptOrders,
    deletedPrompts,
    purgedPrompts,
    promptsAtSchema18,
    promptRestoreBases,
    providersAtSchema14,
    modelsAtSchema14,
    deletedProviders,
    purgedProviders,
    needsRebindProviders,
    deletedModels,
    purgedModels,
    needsRebindModels,
    restoreFollowUps,
    purgeFollowUps,
    ...rawJournal
  } = state
  if (Object.keys(deferredModelRestores).length) {
    const value = { binding: state.binding, restores: deferredModelRestores }
    db.insert(appStateTable)
      .values({ key: deferredModelRestoreKey, value })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value } })
      .run()
  } else {
    db.delete(appStateTable).where(eq(appStateTable.key, deferredModelRestoreKey)).run()
  }
  // An older client can rewrite the journal without clearing its recovery epoch.
  if (epoch > 1) {
    const value = { binding: state.binding, epoch }
    db.insert(appStateTable)
      .values({ key: epochStateKey, value })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value } })
      .run()
  }
  const orderKey = providerOrderSyncKey.value
  const orderRevision = rawJournal.revisions[orderKey]
  const orderPending = rawJournal.pending[orderKey]
  const orderFrozen = rawJournal.frozen?.preference.key === orderKey ? rawJournal.frozen : undefined
  const orderConflict = rawJournal.conflicts[orderKey]
  const orderDeferred = deferredBatches[orderKey]
  const journal = {
    ...rawJournal,
    revisions: { ...rawJournal.revisions },
    pending: { ...rawJournal.pending },
    conflicts: { ...rawJournal.conflicts }
  }
  delete journal.revisions[orderKey]
  delete journal.pending[orderKey]
  delete journal.conflicts[orderKey]
  if (journal.frozen?.preference.key === orderKey) journal.frozen = null
  const otherDeferredBatches = { ...deferredBatches }
  delete otherDeferredBatches[orderKey]
  // Preserve the format 14 journal shape when reopening an older binary.
  const take = <T>(map: Partial<Record<SyncRecord['key'], T>>, matches: (key: string) => boolean) => {
    const entries: Partial<Record<SyncRecord['key'], T>> = {}
    for (const key of Object.keys(map) as SyncRecord['key'][]) {
      if (!matches(key)) continue
      entries[key] = map[key]
      delete map[key]
    }
    return entries
  }
  const generationFrozen =
    journal.frozen && isAssistantGenerationSyncRecord(journal.frozen.preference) ? journal.frozen : undefined
  if (generationFrozen) journal.frozen = null
  const generation = {
    binding: state.binding,
    revisions: take(journal.revisions, isAssistantGenerationKey),
    values: assistantGeneration,
    pending: take(journal.pending, isAssistantGenerationKey),
    frozen: generationFrozen,
    deferred: take(otherDeferredBatches, isAssistantGenerationKey),
    conflicts: take(journal.conflicts, isAssistantGenerationKey)
  }
  if (
    generationFrozen ||
    [generation.revisions, generation.values, generation.pending, generation.deferred, generation.conflicts].some(
      (entries) => Object.keys(entries).length
    )
  ) {
    db.insert(appStateTable)
      .values({ key: assistantGenerationStateKey, value: generation })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value: generation } })
      .run()
  } else {
    db.delete(appStateTable).where(eq(appStateTable.key, assistantGenerationStateKey)).run()
  }
  // Format 15 readers must be able to rewrite their journal while these records are held.
  const isModelSettingKey = (key: string) => key.startsWith('model_setting/')
  const settingsFrozen =
    journal.frozen && isModelSettingSyncRecord(journal.frozen.preference) ? journal.frozen : undefined
  if (settingsFrozen) journal.frozen = null
  const settings = {
    binding: state.binding,
    revisions: take(journal.revisions, isModelSettingKey),
    reviews: modelSettingReviews,
    pending: take(journal.pending, isModelSettingKey),
    frozen: settingsFrozen,
    deferred: take(otherDeferredBatches, isModelSettingKey),
    conflicts: take(journal.conflicts, isModelSettingKey)
  }
  if (
    settingsFrozen ||
    [settings.revisions, settings.reviews, settings.pending, settings.deferred, settings.conflicts].some(
      (entries) => Object.keys(entries).length
    )
  ) {
    db.insert(appStateTable)
      .values({ key: modelSettingStateKey, value: settings })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value: settings } })
      .run()
  } else {
    db.delete(appStateTable).where(eq(appStateTable.key, modelSettingStateKey)).run()
  }
  // Format 16 readers can continue rewriting their original journal.
  const isPromptOrderKey = (key: string) => key.startsWith('prompt_order/')
  const promptOrderFrozen =
    journal.frozen && isPromptOrderSyncRecord(journal.frozen.preference) ? journal.frozen : undefined
  if (promptOrderFrozen) journal.frozen = null
  const promptOrder = {
    binding: state.binding,
    revisions: take(journal.revisions, isPromptOrderKey),
    orders: promptOrders,
    pending: take(journal.pending, isPromptOrderKey),
    frozen: promptOrderFrozen,
    deferred: take(otherDeferredBatches, isPromptOrderKey),
    conflicts: take(journal.conflicts, isPromptOrderKey)
  }
  if (
    promptOrderFrozen ||
    [promptOrder.revisions, promptOrders, promptOrder.pending, promptOrder.deferred, promptOrder.conflicts].some(
      (entries) => Object.keys(entries).length
    )
  ) {
    db.insert(appStateTable)
      .values({ key: promptOrderStateKey, value: promptOrder })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value: promptOrder } })
      .run()
  } else {
    db.delete(appStateTable).where(eq(appStateTable.key, promptOrderStateKey)).run()
  }
  const promptLifecycleFrozen =
    journal.frozen && isPromptLifecycleSyncRecord(journal.frozen.preference) ? journal.frozen : undefined
  if (promptLifecycleFrozen) journal.frozen = null
  const promptLifecycle = {
    binding: state.binding,
    deleted: deletedPrompts,
    purged: purgedPrompts,
    upgraded: promptsAtSchema18,
    restoreBases: promptRestoreBases,
    pending: take(journal.pending, (key) => isPromptLifecycleSyncRecord(journal.pending[key]!.preference)),
    frozen: promptLifecycleFrozen,
    deferred: take(otherDeferredBatches, (key) => isPromptLifecycleSyncRecord(otherDeferredBatches[key]!.preference))
  }
  if (
    promptLifecycleFrozen ||
    [
      deletedPrompts,
      purgedPrompts,
      promptsAtSchema18,
      promptRestoreBases,
      promptLifecycle.pending,
      promptLifecycle.deferred
    ].some((entries) => Object.keys(entries).length)
  ) {
    db.insert(appStateTable)
      .values({ key: promptLifecycleStateKey, value: promptLifecycle })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value: promptLifecycle } })
      .run()
  } else {
    db.delete(appStateTable).where(eq(appStateTable.key, promptLifecycleStateKey)).run()
  }
  const hasProviderAliases = Object.keys(state.providerAliases).length > 0
  const hasAliases = Object.keys(state.definitionAliases).length > 0
  db.insert(appStateTable)
    .values({
      key: hasProviderAliases ? providerMappedStateKey : hasAliases ? mappedStateKey : stateKey,
      value: journal
    })
    .onConflictDoUpdate({ target: appStateTable.key, set: { value: journal } })
    .run()
  if (hasAliases || hasProviderAliases) {
    // Older builds recognize restore holds in their last supported journal.
    const hold = {
      binding: hasProviderAliases ? providerMappedProfileLegacyHold : mappedProfileLegacyHold,
      backupRestore: {},
      cursor: 0,
      checkpoint: '',
      revisions: {},
      pending: {},
      frozen: null,
      conflicts: {}
    }
    db.insert(appStateTable)
      .values((hasProviderAliases ? [stateKey, mappedStateKey] : [stateKey]).map((key) => ({ key, value: hold })))
      .onConflictDoUpdate({ target: appStateTable.key, set: { value: hold } })
      .run()
  }
  if (Object.keys(heldProviders).length || Object.keys(heldModels).length) {
    // Older readers can rewrite the main journal while these records wait for review.
    const value = { heldProviders, heldModels }
    db.insert(appStateTable)
      .values({ key: heldProviderModelKey, value })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value } })
      .run()
  } else {
    db.delete(appStateTable).where(eq(appStateTable.key, heldProviderModelKey)).run()
  }
  if (Object.keys(otherDeferredBatches).length) {
    // Older clients can rewrite the main journal without preserving new fields.
    const value = { binding: state.binding, deferredBatches: otherDeferredBatches }
    db.insert(appStateTable)
      .values({ key: deferredBatchKey, value })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value } })
      .run()
  } else {
    db.delete(appStateTable).where(eq(appStateTable.key, deferredBatchKey)).run()
  }
  if (orderRevision || orderPending || orderFrozen || orderConflict || orderDeferred || providerOrderValue.length) {
    // Keep format 13 records out of the main journal so older readers can still parse it.
    const value = {
      binding: state.binding,
      ...(orderRevision ? { revision: orderRevision } : {}),
      ...(orderPending ? { pending: orderPending } : {}),
      ...(orderFrozen ? { frozen: orderFrozen } : {}),
      ...(orderConflict ? { conflict: orderConflict } : {}),
      ...(orderDeferred ? { deferred: orderDeferred } : {}),
      ...(providerOrderValue.length ? { providerOrder: providerOrderValue } : {})
    }
    db.insert(appStateTable)
      .values({ key: providerOrderStateKey, value })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value } })
      .run()
  } else {
    db.delete(appStateTable).where(eq(appStateTable.key, providerOrderStateKey)).run()
  }
  if (heldPullBatches.length) {
    const value = { binding: state.binding, batches: heldPullBatches }
    const key = epoch > 1 ? epochHeldPullIndexKey : heldPullIndexKey
    db.insert(appStateTable)
      .values({ key, value })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value } })
      .run()
    if (epoch > 1) db.delete(appStateTable).where(eq(appStateTable.key, heldPullIndexKey)).run()
  }
  if (
    Object.keys(providersAtSchema14).length ||
    Object.keys(modelsAtSchema14).length ||
    Object.keys(deletedProviders).length ||
    Object.keys(purgedProviders).length ||
    Object.keys(needsRebindProviders).length ||
    Object.keys(deletedModels).length ||
    Object.keys(purgedModels).length ||
    Object.keys(needsRebindModels).length ||
    Object.keys(restoreFollowUps).length ||
    Object.keys(purgeFollowUps).length
  ) {
    // Tombstones must survive older readers rewriting the main journal.
    const value = {
      binding: state.binding,
      providersAtSchema14,
      modelsAtSchema14,
      deletedProviders,
      purgedProviders,
      needsRebindProviders,
      deletedModels,
      purgedModels,
      needsRebindModels,
      restoreFollowUps,
      purgeFollowUps
    }
    db.insert(appStateTable)
      .values({ key: lifecycleStateKey, value })
      .onConflictDoUpdate({ target: appStateTable.key, set: { value } })
      .run()
  } else {
    db.delete(appStateTable).where(eq(appStateTable.key, lifecycleStateKey)).run()
  }
}

export function holdPreferenceSyncBatch(
  tx: DbOrTx,
  state: PreferenceSyncState,
  batch: HeldPreferenceSyncBatch,
  checkpoint: string,
  changes: readonly unknown[]
): void {
  if (batch.first !== state.cursor + 1 || batch.entities.length !== changes.length)
    throw new Error('Preference sync cursor changed while retaining a batch')
  const retained = state.epoch > 1 ? { ...batch, epoch: state.epoch } : batch
  tx.insert(appStateTable)
    .values({ key: heldPullKey(retained), value: changes })
    .run()
  state.heldPullBatches.push(retained)
  state.cursor += changes.length
  state.checkpoint = checkpoint
  writePreferenceSyncState(tx, state)
}

export function readHeldPreferenceSyncBatch(db: DbOrTx, batch: HeldPreferenceSyncBatch) {
  const row = db
    .select({ value: appStateTable.value })
    .from(appStateTable)
    .where(eq(appStateTable.key, heldPullKey(batch)))
    .get()
  if (!row) throw new Error('Preference sync could not find the retained batch')
  const changes = z.array(heldOperation).parse(row.value)
  if (
    changes.length !== batch.entities.length ||
    changes.some((op, index) => op.seq !== batch.first + index || op.entity !== batch.entities[index])
  )
    throw new Error('Preference sync retained batch does not match its index')
  return changes
}

export function removeHeldPreferenceSyncBatch(
  tx: DbOrTx,
  state: PreferenceSyncState,
  ref: HeldPreferenceSyncBatchRef
): void {
  const retained = state.heldPullBatches.findIndex((batch) => batch.first === ref.first && batch.epoch === ref.epoch)
  if (retained === -1) throw new Error('Preference sync retained batch changed')
  state.heldPullBatches.splice(retained, 1)
  tx.delete(appStateTable)
    .where(eq(appStateTable.key, heldPullKey(ref)))
    .run()
  if (state.heldPullBatches.length === 0)
    tx.delete(appStateTable)
      .where(inArray(appStateTable.key, [heldPullIndexKey, epochHeldPullIndexKey]))
      .run()
}

export function heldSyncRequirements(
  operations: readonly Pick<z.infer<typeof heldOperation>, 'kind' | 'schemaVersion' | 'action'>[]
) {
  let preferenceVersion = 1
  let modelVersion = 1
  for (const op of operations) {
    const version = op.schemaVersion ?? 1
    if (
      op.kind === 'preference' ||
      op.kind === 'prompt' ||
      ((op.kind === 'user_provider' || op.kind === 'user_model') && (op.action !== undefined || version === 14))
    ) {
      preferenceVersion = Math.max(preferenceVersion, version)
    } else if (op.kind === 'user_model') {
      modelVersion = Math.max(modelVersion, version)
    }
  }
  return { preferenceVersion, modelVersion }
}

export function enqueuePreferenceSync(db: DbOrTx, binding: string, preference: SyncPreferenceRecord): void {
  const state = readPreferenceSyncState(db, binding)
  delete state.unassociatedPreferences[preference.key]
  const referenceKey = preferenceReferenceKey.safeParse(preference.key).data
  if (referenceKey) delete state.deferredReferences[referenceKey]
  const choiceKey = localOnlyPreferenceKey.safeParse(preference.key).data
  const remote = choiceKey && state.localOnlyChoices[choiceKey]?.remote
  if (choiceKey) delete state.localOnlyChoices[choiceKey]
  if (!remote) enqueueSyncRecord(state, preference)
  else if (!isEqual(preference.value, remote.value)) state.conflicts[preference.key] = { local: preference, remote }
  writePreferenceSyncState(db, state)
}

export function retainLocalPreferenceChoice(state: PreferenceSyncState, input: string): void {
  const key = localOnlyPreferenceKey.safeParse(input).data
  if (!key) return
  const referenceKey = preferenceReferenceKey.safeParse(key).data
  const remote = syncPreferenceRecord.safeParse(
    state.conflicts[key]?.remote ?? (referenceKey ? state.deferredReferences[referenceKey] : undefined)
  )
  if (referenceKey) delete state.deferredReferences[referenceKey]
  state.localOnlyChoices[key] = remote.success ? { remote: remote.data } : (state.localOnlyChoices[key] ?? {})
  delete state.unassociatedPreferences[key]
  delete state.pending[key]
  delete state.conflicts[key]
}

export function enqueueDefaultModelSync(
  db: DbOrTx,
  binding: string,
  key: DefaultModelKey,
  value: unknown,
  previous: unknown,
  previousWasPreset: boolean
): void {
  const state = readPreferenceSyncState(db, binding)
  delete state.unassociatedPreferences[key]
  const reference = syncPreference.safeParse({
    key,
    value: typeof value === 'string' ? getSyncModelWireId(state, value) : value
  })
  delete state.deferredDefaults[key]
  if (reference.success && isSyncDefaultModel(reference.data)) {
    const { value } = reference.data
    const linked = typeof value === 'string' && isSyncEntityTracked(state.models[`model/${value}`])
    const previousWireId = typeof previous === 'string' ? getSyncModelWireId(state, previous) : undefined
    const previousLinked = previousWireId !== undefined && isSyncEntityTracked(state.models[`model/${previousWireId}`])
    if (
      linked ||
      (value !== null && typeof value === 'object') ||
      (value === null &&
        (previousLinked || previousWasPreset || state.pending[key] || state.frozen?.preference.key === key))
    ) {
      enqueueSyncRecord(state, reference.data)
      writePreferenceSyncState(db, state)
      return
    }
  }
  delete state.pending[key]
  writePreferenceSyncState(db, state)
}

export function isSyncEntityTracked(membership: 'linked' | 'importing' | 'removed' | 'blocked' | undefined): boolean {
  return membership === 'linked' || membership === 'importing'
}

export function discardPendingTranslateLanguageReferences(
  state: PreferenceSyncState,
  code: string,
  retainChoices = false
): void {
  for (const entry of Object.values(state.pending)) {
    const record = entry?.preference
    if (!record || !referencedCustomLanguageCodes(record.key, record.value).includes(code)) continue
    if (retainChoices) retainLocalPreferenceChoice(state, record.key)
    else delete state.pending[record.key]
  }
}

export function discardPendingPromptBindingImports(
  state: PreferenceSyncState,
  matches: (identity: ReturnType<typeof getSyncPromptBindingIdentity>) => boolean,
  retainPrompts = false
): boolean {
  const affectedPrompts = new Set<SyncPrompt['key']>()
  for (const key of Object.keys(state.linkedPromptBindings) as SyncPromptBinding['key'][]) {
    if (state.linkedPromptBindings[key] !== 'importing' || state.frozen?.preference.key === key) continue
    const identity = getSyncPromptBindingIdentity(key)
    if (!matches(identity)) continue
    delete state.pending[key]
    delete state.linkedPromptBindings[key]
    affectedPrompts.add(`prompt/${identity.promptId}`)
  }

  if (!retainPrompts) {
    for (const key of affectedPrompts) {
      const pending = state.pending[key]?.preference ?? state.localOnlyPrompts[key]
      if (
        state.prompts[key] !== 'importing' ||
        state.frozen?.preference.key === key ||
        !pending ||
        !isPromptSyncRecord(pending) ||
        pending.value.visibility !== 'restricted'
      )
        continue
      const prefix = `prompt_binding/${key.slice('prompt/'.length)}/`
      if (Object.keys(state.linkedPromptBindings).some((binding) => binding.startsWith(prefix))) continue
      delete state.pending[key]
      delete state.prompts[key]
      delete state.localOnlyPrompts[key]
    }
  }
  return affectedPrompts.size > 0
}

function retainPendingQuickAssistantChoice(state: PreferenceSyncState, assistantKey: SyncAssistant['key']): void {
  const key = 'feature.quick_assistant.assistant_id'
  const preference = state.pending[key]?.preference
  if (preference?.key === key && `assistant/${preference.value}` === assistantKey) {
    state.unassociatedPreferences[key] = preference
    delete state.pending[key]
  }
}

export function cancelPendingDefinitionImport(
  state: PreferenceSyncState,
  kind: 'agent' | 'assistant',
  id: string
): boolean {
  if (kind === 'agent') {
    const key = `agent/${id}` as const
    if (state.agentDefinitions[key]?.status !== 'importing') return false
    delete state.pending[key]
    if (state.frozen?.preference.key !== key) delete state.agentDefinitions[key]
  } else {
    const key = `assistant/${id}` as const
    if (state.assistantDefinitions[key]?.status !== 'importing') return false
    delete state.pending[key]
    delete state.pending[`assistant_generation/${id}`]
    retainPendingQuickAssistantChoice(state, key)
    if (state.frozen?.preference.key !== key) delete state.assistantDefinitions[key]
  }
  return true
}

function createSyncConflict(state: PreferenceSyncState, local: SyncRecord, remote: SyncRecord) {
  if (!isProviderSyncOrderRecord(remote)) return { local, remote }
  const providerMembers = Object.entries(state.providers).flatMap(([key, membership]) =>
    membership === 'linked' ? [key.slice('provider/'.length)] : []
  )
  return { local, remote, providerMembers }
}

export function syncRecordEquivalent(local: SyncRecord, remote: SyncRecord): boolean {
  if (isPromptLifecycleSyncRecord(local) || isPromptLifecycleSyncRecord(remote)) return isEqual(local, remote)
  if (isProviderLifecycleSyncRecord(local) || isProviderLifecycleSyncRecord(remote)) {
    return (
      isProviderLifecycleSyncRecord(local) &&
      isProviderLifecycleSyncRecord(remote) &&
      local.action === remote.action &&
      local.restoreRevision === remote.restoreRevision
    )
  }
  if (isModelLifecycleSyncRecord(local) || isModelLifecycleSyncRecord(remote)) {
    return (
      isModelLifecycleSyncRecord(local) &&
      isModelLifecycleSyncRecord(remote) &&
      local.action === remote.action &&
      local.restoreRevision === remote.restoreRevision
    )
  }
  return isEqual(local.value, remote.value)
}

function purgeLifecycleRelatedState(state: PreferenceSyncState, record: SyncProviderLifecycle | SyncModelLifecycle) {
  const key = record.key
  if (isProviderLifecycleSyncRecord(record)) {
    const providerId = key.slice('provider/'.length)
    delete state.providersAtSchema14[key]
    delete state.pending[key]
    delete state.heldProviders[key]
    if (state.frozen?.preference.key === key) state.frozen = null
    discardProviderSettingsForPurge(state, providerId)
    for (const entries of [state.deferredModelRestores, state.deferredModels, state.heldModels]) {
      for (const modelKey of Object.keys(entries) as SyncModel['key'][]) {
        if (modelKey.startsWith(`model/${providerId}::`)) delete entries[modelKey]
      }
    }
    for (const modelSyncKey of Object.keys(state.models) as SyncModel['key'][]) {
      if (!modelSyncKey.startsWith(`model/${providerId}::`)) continue
      state.purgedModels[modelSyncKey] = state.revisions[modelSyncKey] ?? state.revisions[key] ?? 1
      state.models[modelSyncKey] = 'removed'
      delete state.deletedModels[modelSyncKey]
      delete state.needsRebindModels[modelSyncKey]
      delete state.pending[modelSyncKey]
      delete state.conflicts[modelSyncKey]
      delete state.deferredModels[modelSyncKey]
      delete state.heldModels[modelSyncKey]
      delete state.restoreFollowUps[modelSyncKey]
      delete state.purgeFollowUps[modelSyncKey]
      delete state.modelsAtSchema14[modelSyncKey]
      cancelPendingModelChanges(state, modelSyncKey, false)
    }
  } else {
    const modelKey = key as SyncModelLifecycle['key']
    delete state.modelsAtSchema14[modelKey]
    delete state.pending[modelKey]
    delete state.conflicts[modelKey]
    delete state.heldModels[modelKey]
    delete state.deferredModels[modelKey]
    delete state.deferredModelRestores[modelKey]
    delete state.restoreFollowUps[modelKey]
    delete state.purgeFollowUps[modelKey]
    if (state.frozen?.preference.key === modelKey) state.frozen = null
    discardModelSettingsForPurge(state, modelKey.slice('model/'.length))
    cancelPendingModelChanges(state, modelKey, false)
  }
}

type SyncEpochCursor = { epoch: number; after: number; checkpoint: string }
export type SyncErasureTransition = {
  from: SyncEpochCursor
  to: SyncEpochCursor
  erasedEntities: readonly string[]
  roots: readonly { entity: string; kind: 'user_provider' | 'user_model' | 'prompt'; revision: number }[]
  entityId: (key: string) => string
}

export function applySyncErasureTransition(
  tx: DbOrTx,
  state: PreferenceSyncState,
  transition: SyncErasureTransition
): SyncRecord[] {
  const { from, to, roots, erasedEntities, entityId } = transition
  if (
    state.epoch !== from.epoch ||
    state.cursor !== from.after ||
    state.checkpoint !== from.checkpoint ||
    to.epoch <= from.epoch ||
    to.after > from.after
  ) {
    throw new Error('Preference sync recovery does not match the applied history')
  }

  const keys = new Set([
    ...Object.keys(state.revisions),
    ...Object.keys(state.providers),
    ...Object.keys(state.models),
    ...Object.keys(state.prompts),
    ...Object.keys(state.deferredPromptBindings),
    ...Object.keys(state.pending),
    ...Object.keys(state.conflicts),
    ...Object.keys(state.deferredBatches),
    state.frozen?.preference.key
  ])
  const erased = new Set(erasedEntities)
  for (const batch of [...state.heldPullBatches]) {
    const changes = readHeldPreferenceSyncBatch(tx, batch)
    const kept = changes.filter(({ entity }) => !erased.has(entity))
    if (kept.length === changes.length) continue
    if (kept.length === 0) {
      removeHeldPreferenceSyncBatch(tx, state, batch)
      continue
    }
    // Positions are local to the retained batch and outside its authenticated payload.
    const value = kept.map((op, i) => ({ ...op, seq: batch.first + i }))
    tx.update(appStateTable)
      .set({ value })
      .where(eq(appStateTable.key, heldPullKey(batch)))
      .run()
    Object.assign(batch, { entities: kept.map(({ entity }) => entity), ...heldSyncRequirements(kept) })
  }
  const matched = new Map<string, SyncRecord['key']>()
  for (const key of keys) {
    if (!key) continue
    const entity = entityId(key)
    if (erased.has(entity)) matched.set(entity, syncKey.parse(key))
  }

  const visible: SyncRecord[] = []
  for (const { entity, kind, revision } of roots) {
    const key = matched.get(entity)
    if (!key) continue
    if (kind === 'prompt') {
      const record = syncPromptLifecycle.parse({ key, action: 'purge', value: null })
      if ((state.revisions[record.key] ?? 0) > revision || (state.purgedPrompts[record.key] ?? 0) > revision)
        throw new Error('Preference sync recovery would roll back a prompt deletion')
      if (purgePromptState(state, record.key, revision)) visible.push(record)
      continue
    }
    const schema = kind === 'user_model' ? syncModelLifecycle : syncProviderLifecycle
    const record = schema.parse({ key, action: 'purge', value: null })
    const maps = lifecycleStateFor(state, record)
    if ((state.revisions[key] ?? 0) > revision || (maps.purged[key] ?? 0) > revision)
      throw new Error('Preference sync recovery would roll back a deletion')
    maps.purged[key] = revision
    delete maps.deleted[key]
    delete maps.needsRebind[key]
    delete state.restoreFollowUps[key]
    delete state.purgeFollowUps[key]
    purgeLifecycleRelatedState(state, record)
    delete state.conflicts[key]
    clearFrozenSyncEdit(state, key)
    state.revisions[key] = revision
    visible.push(record)
  }
  for (const key of matched.values()) discardSettingDraft(state, key)

  state.epoch = to.epoch
  state.cursor = to.after
  state.checkpoint = to.checkpoint
  delete state.uploadHold
  return visible
}

function discardSettingDraft(state: PreferenceSyncState, key: SyncRecord['key']): void {
  delete state.pending[key]
  delete state.conflicts[key]
  clearFrozenSyncEdit(state, key)
}

function purgePromptState(state: PreferenceSyncState, key: SyncPrompt['key'], revision: number): boolean {
  const project = state.prompts[key] === 'linked'
  const pending = state.pending[key]?.preference
  const frozen = findFrozenSyncEdit(state, key)?.preference
  const local = state.localOnlyPrompts[key] ?? state.conflicts[key]?.local ?? pending ?? frozen
  const requested = [pending, frozen].some(
    (record) => record && isPromptLifecycleSyncRecord(record) && record.action === 'purge'
  )
  delete state.localOnlyPrompts[key]
  if (project && !requested && local) {
    if (isPromptSyncRecord(local)) state.localOnlyPrompts[key] = local
    if (isPromptLifecycleSyncRecord(local) && local.action === 'restore')
      state.localOnlyPrompts[key] = { key, value: local.value }
  }
  discardSettingDraft(state, key)
  delete state.deletedPrompts[key]
  delete state.promptRestoreBases[key]
  state.purgedPrompts[key] = revision
  state.revisions[key] = revision
  if (project) state.prompts[key] = 'removed'

  const id = key.slice('prompt/'.length)
  const prefix = `prompt_binding/${id}/`
  const bindings = new Set([
    ...Object.keys(state.revisions),
    ...Object.keys(state.pending),
    ...Object.keys(state.deferredBatches),
    ...Object.keys(state.conflicts),
    ...Object.keys(state.linkedPromptBindings),
    ...Object.keys(state.localPromptBindings),
    ...Object.keys(state.confirmedPromptBindings),
    ...Object.keys(state.deferredPromptBindings),
    state.frozen?.preference.key
  ])
  for (const binding of bindings) {
    if (!binding?.startsWith(prefix)) continue
    const key = promptBindingKey.parse(binding)
    discardSettingDraft(state, key)
    delete state.revisions[key]
    delete state.linkedPromptBindings[key]
    delete state.localPromptBindings[key]
    delete state.confirmedPromptBindings[key]
    delete state.deferredPromptBindings[key]
  }
  for (const order of Object.values(state.promptOrders)) {
    if (order) order.value = order.value.filter((member) => member !== id)
  }
  return project
}

export function discardModelSettingsForPurge(state: PreferenceSyncState, id: string): void {
  for (const setting of ['endpoints', 'enabled'] as const) {
    const key = modelSettingKey.safeParse(`model_setting/${id}/${setting}`).data
    if (!key) continue
    delete state.modelSettingReviews[key]
    discardSettingDraft(state, key)
  }
}

export function discardProviderSettingsForPurge(state: PreferenceSyncState, providerId: string): void {
  for (const endpoint of providerEndpointType.options) {
    const key = providerEndpointKey.safeParse(`provider_endpoint/${providerId}/${endpoint}`).data
    if (!key) continue
    delete state.providerEndpointReviews[key]
    discardSettingDraft(state, key)
  }
  for (const setting of ['default-endpoint', 'enabled'] as const) {
    const key = providerSettingKey.safeParse(`provider_setting/${providerId}/${setting}`).data
    if (!key) continue
    delete state.providerSettingReviews[key]
    discardSettingDraft(state, key)
  }

  const drafts = [
    ...Object.keys(state.pending),
    ...Object.keys(state.conflicts),
    ...Object.keys(state.deferredBatches),
    ...Object.keys(state.modelSettingReviews),
    state.frozen?.preference.key
  ]
  const ids = new Set(
    drafts.flatMap((key) => (key?.startsWith(`model_setting/${providerId}::`) ? [modelSettingId(key)] : []))
  )
  for (const id of ids) discardModelSettingsForPurge(state, id)
}

function lifecycleStateFor(state: PreferenceSyncState, record: SyncProviderLifecycle | SyncModelLifecycle) {
  const key = record.key as string
  return isProviderLifecycleSyncRecord(record)
    ? {
        key,
        deleted: state.deletedProviders as Partial<Record<string, number>>,
        purged: state.purgedProviders as Partial<Record<string, number>>,
        needsRebind: state.needsRebindProviders as Partial<Record<string, true>>
      }
    : {
        key,
        deleted: state.deletedModels as Partial<Record<string, number>>,
        purged: state.purgedModels as Partial<Record<string, number>>,
        needsRebind: state.needsRebindModels as Partial<Record<string, true>>
      }
}

export function enqueueSyncRecord(state: PreferenceSyncState, record: SyncRecord): void {
  const { key } = record
  const conflict = state.conflicts[key]
  if (conflict) {
    state.conflicts[key] = { ...conflict, local: record }
  } else {
    state.pending[key] = { preference: record, baseRevision: state.revisions[key] ?? 0 }
  }
}

export function archiveModelSyncConflict(
  tx: DbOrTx,
  version: string,
  conflict: {
    binding: string
    local: SyncModel | SyncPresetModel | SyncModelSetting
    remote: SyncModel | SyncPresetModel | SyncModelSetting
  }
): void {
  // Older readers rewrite the active sync state, so recovery needs its own entry.
  tx.insert(appStateTable)
    .values({ key: `sync.model-conflict-recovery.v1.${version}`, value: conflict })
    .onConflictDoNothing()
    .run()
}

export function discardLocalAssistantGroupReferences(state: PreferenceSyncState, id: string): void {
  for (const entry of Object.values(state.assistantDefinitions)) {
    if (entry?.value.groupId === id) delete entry.value.groupId
  }
  for (const entry of Object.values(state.pending)) {
    if (entry && isAssistantSyncRecord(entry.preference) && entry.preference.value.groupId === id)
      delete entry.preference.value.groupId
  }
  for (const key of Object.keys(state.deferredAssistantGroups) as Array<SyncAssistant['key']>) {
    if (state.deferredAssistantGroups[key] === id) delete state.deferredAssistantGroups[key]
  }
}

function overlayModelConfiguration(older: SyncModel, newer: SyncModel): SyncModel {
  if (!older.value.configuration) return newer
  return {
    ...newer,
    value: {
      ...newer.value,
      configuration: { ...older.value.configuration, ...newer.value.configuration }
    }
  }
}

function cancelPendingModelChanges(state: PreferenceSyncState, key: SyncModel['key'], retainChoices: boolean): boolean {
  let changed = false
  if (state.pending[key]) {
    delete state.pending[key]
    changed = true
  }
  for (const entry of Object.values(state.pending)) {
    const preference = entry?.preference
    if (
      preference &&
      (isSyncDefaultModel(preference) || preference.key === 'chat.context_settings.compress.model_id') &&
      typeof preference.value === 'string' &&
      `model/${preference.value}` === key
    ) {
      if (retainChoices) state.unassociatedPreferences[preference.key] = preference
      delete state.pending[preference.key]
      changed = true
    }
  }
  return changed
}

export function discardPendingModelReferences(state: PreferenceSyncState, id: string): boolean {
  const key = modelKey.safeParse(`model/${id}`).data
  if (!key) return false
  return cancelPendingModelChanges(state, key, true)
}

export function markSyncModelRemoved(state: PreferenceSyncState, id: string): boolean {
  const key = modelKey.safeParse(`model/${id}`).data
  if (!key || !isSyncEntityTracked(state.models[key])) return false
  state.models[key] = 'removed'
  discardModelSettingsForPurge(state, id)
  cancelPendingModelChanges(state, key, false)
  return true
}

function cancelModelImport(state: PreferenceSyncState, key: SyncModel['key']): void {
  delete state.models[key]
  delete state.purgeFollowUps[key]
  cancelPendingModelChanges(state, key, true)
}

export function refreshProviderOrderConflict(state: PreferenceSyncState, current: readonly string[]): void {
  const key = providerOrderSyncKey.value
  const conflict = state.conflicts[key]
  if (!conflict || !isProviderSyncOrderRecord(conflict.local)) return
  const currentIds = new Set(current)
  const removed = new Set((conflict.providerMembers ?? []).filter((id) => !currentIds.has(id)))
  if (!conflict.providerMembers) {
    for (const id of conflict.local.value) {
      if (!currentIds.has(id) && state.providers[`provider/${id}`] === 'removed') removed.add(id)
    }
  }
  const local = syncProviderOrder.safeParse({
    key,
    value: mergeProviderOrder(conflict.local.value, current).filter((id) => !removed.has(id))
  })
  if (local.success) state.conflicts[key] = { ...conflict, local: local.data, providerMembers: [...current] }
  else delete state.conflicts[key]
}

export function removeProviderFromPendingOrder(state: PreferenceSyncState, providerId: string): void {
  const key = providerOrderSyncKey.value
  const edit = state.pending[key]
  if (edit && isProviderSyncOrderRecord(edit.preference) && edit.preference.value.includes(providerId)) {
    const remaining = edit.preference.value.filter((id) => id !== providerId)
    if (remaining.length < 2) delete state.pending[key]
    else edit.preference.value = remaining
  }
  const current = state.providerOrder.filter((id) => id !== providerId)
  state.providerOrder = current.length < 2 ? [] : current
}

function cancelProviderImport(state: PreferenceSyncState, record: SyncProvider): void {
  delete state.providers[record.key]
  delete state.purgeFollowUps[record.key]
  delete state.pending[record.key]
  const providerId = record.key.slice('provider/'.length)
  removeProviderFromPendingOrder(state, providerId)
  for (const entry of Object.values(state.pending)) {
    const preference = entry?.preference
    if (!preference) continue
    if (
      (isProviderEndpointSyncRecord(preference) &&
        providerEndpointIdentity(preference.key).providerId === providerId) ||
      (isProviderSettingSyncRecord(preference) && providerSettingId(preference.key) === providerId)
    ) {
      delete state.pending[preference.key]
    }
  }
  for (const key of Object.keys(state.models) as SyncModel['key'][]) {
    if (state.models[key] === 'importing' && key.startsWith(`model/${providerId}::`)) cancelModelImport(state, key)
  }
}

function acceptImportedEntity(state: PreferenceSyncState, record: SyncRecord, ownOperation: boolean): boolean {
  // Matching an imported definition by value does not establish its ownership.
  if (isProviderSyncRecord(record) && state.providers[record.key] === 'importing') {
    if (ownOperation) state.providers[record.key] = 'linked'
    else {
      cancelProviderImport(state, record)
      state.heldProviders[record.key] = record
      return false
    }
  } else if (isModelSyncRecord(record) && state.models[record.key] === 'importing') {
    if (ownOperation) state.models[record.key] = 'linked'
    else {
      cancelModelImport(state, record.key)
      state.heldModels[record.key] = record
      return false
    }
  } else if (isTranslateLanguageSyncRecord(record) && state.translateLanguages[record.key] === 'importing') {
    if (ownOperation) state.translateLanguages[record.key] = record.value ? 'linked' : 'removed'
    else {
      delete state.translateLanguages[record.key]
      delete state.pending[record.key]
      state.heldTranslateLanguages[record.key] = record
      discardPendingTranslateLanguageReferences(state, record.key.slice('translate_language/'.length), true)
      return false
    }
  }
  return true
}

function acceptImportedDefinition(state: PreferenceSyncState, record: SyncRecord, ownOperation: boolean): boolean {
  if (isAgentSyncRecord(record)) {
    const current = state.agentDefinitions[record.key]
    if (current?.status !== 'importing') return true
    if (ownOperation) current.status = 'linked'
    else {
      state.agentDefinitions[record.key] = { status: 'blocked', value: record.value }
      discardPendingPromptBindingImports(
        state,
        ({ targetId, targetType }) => record.key === `${targetType}/${targetId}`
      )
    }
  } else if (isAssistantSyncRecord(record)) {
    const current = state.assistantDefinitions[record.key]
    if (current?.status !== 'importing') return true
    if (ownOperation) current.status = 'linked'
    else {
      state.assistantDefinitions[record.key] = { status: 'blocked', value: record.value }
      delete state.pending[`assistant_generation/${record.key.slice('assistant/'.length)}`]
      retainPendingQuickAssistantChoice(state, record.key)
      discardPendingPromptBindingImports(
        state,
        ({ targetId, targetType }) => record.key === `${targetType}/${targetId}`
      )
    }
  } else if (isGroupSyncRecord(record)) {
    const current = state.assistantGroups[record.key]
    if (current?.status !== 'importing') return true
    if (ownOperation) current.status = 'linked'
    else {
      state.assistantGroups[record.key] = {
        status: 'blocked',
        value: { entityType: 'assistant', name: record.value.name }
      }
      discardLocalAssistantGroupReferences(state, record.key.slice('group/'.length))
    }
  } else {
    return true
  }
  if (!ownOperation) delete state.pending[record.key]
  return ownOperation
}

function acceptImportedPrompt(state: PreferenceSyncState, record: SyncRecord, ownOperation: boolean): boolean {
  if (isPromptSyncRecord(record) && state.prompts[record.key] === 'blocked') {
    const conflict = state.conflicts[record.key]
    if (conflict) {
      state.conflicts[record.key] = { ...conflict, remote: record }
      return false
    }
  }
  if (isPromptSyncRecord(record) && state.prompts[record.key] === 'importing') {
    if (ownOperation) state.prompts[record.key] = 'linked'
    else {
      const local =
        state.localOnlyPrompts[record.key] ?? state.pending[record.key]?.preference ?? state.frozen?.preference
      if (local && isPromptSyncRecord(local) && local.key === record.key)
        state.conflicts[record.key] = createSyncConflict(state, local, record)
      state.prompts[record.key] = 'blocked'
      delete state.pending[record.key]
      discardPendingPromptBindingImports(state, ({ promptId }) => record.key === `prompt/${promptId}`)
      return false
    }
  }
  if (isPromptBindingSyncRecord(record) && state.linkedPromptBindings[record.key] === 'importing') {
    if (ownOperation) state.linkedPromptBindings[record.key] = true
    else {
      delete state.linkedPromptBindings[record.key]
      delete state.pending[record.key]
      const { promptId, targetId, targetType } = getSyncPromptBindingIdentity(record.key)
      const prompt = state.prompts[`prompt/${promptId}`]
      const target = getSyncPromptTargetStatus(state, targetType, targetId)
      if (
        record.value &&
        (prompt === 'importing' || target === 'importing' || isSyncPromptBindingBlocked(state, record.key))
      )
        state.deferredPromptBindings[record.key] = record
      else delete state.deferredPromptBindings[record.key]
      state.localPromptBindings[record.key] = true
      state.confirmedPromptBindings[record.key] = record.value !== null
      return false
    }
  }
  return true
}

export function applyPreferenceSyncChanges(
  state: PreferenceSyncState,
  changes: readonly PreferenceSyncChange[]
): SyncRecord[] {
  const visible = new Map<SyncRecord['key'], SyncRecord>()
  const providerHistory: Array<SyncProvider | SyncProviderLifecycle> = []
  for (const { operationId, revision, preference, schemaVersion } of changes) {
    const { key } = preference
    const previous = state.revisions[key] ?? 0
    if (revision !== previous + 1) throw new Error('Preference sync revision is not consecutive')
    if (isModelSyncRecord(preference)) {
      if (preference.value.configuration !== undefined) state.modelsAtSchema2[preference.key] = true
      else if (state.modelsAtSchema2[preference.key]) throw new Error('Preference sync cannot downgrade a model record')
    }
    if (isSyncDefaultModel(preference)) {
      if (schemaVersion === 8 || (preference.value && typeof preference.value === 'object')) {
        state.defaultsAtSchema8[preference.key] = true
      } else if (schemaVersion === 1 && state.defaultsAtSchema8[preference.key]) {
        throw new Error('Preference sync cannot downgrade a default model record')
      }
    }
    const selection = translateSelectionKey.safeParse(key).data
    if (selection) {
      if (schemaVersion === 10 || referencedCustomLanguageCodes(selection, preference.value).length > 0) {
        state.translateSelectionsAtSchema10[selection] = true
      } else if (schemaVersion !== undefined && state.translateSelectionsAtSchema10[selection]) {
        throw new Error('Preference sync cannot downgrade a translation language selection')
      }
    }
    if (schemaVersion === 14) {
      if (isProviderSyncRecord(preference) || isProviderLifecycleSyncRecord(preference))
        state.providersAtSchema14[preference.key] = true
      else if (isModelSyncRecord(preference) || isModelLifecycleSyncRecord(preference))
        state.modelsAtSchema14[preference.key] = true
    }

    const pending = state.pending[key]
    const frozen = findFrozenSyncEdit(state, key)
    const recovered = pending ? pending.recovered : frozen?.recovered
    const ownOperation = frozen?.operationId === operationId
    if (isPromptLifecycleSyncRecord(preference)) {
      const { key } = preference
      const deleted = state.deletedPrompts[key]
      if (state.purgedPrompts[key] !== undefined) throw new Error('Preference sync prompt was permanently deleted')
      if (preference.action === 'purge') {
        if (deleted !== previous) throw new Error('Preference sync can permanently delete only the current archive')
        if (purgePromptState(state, key, revision)) visible.set(key, preference)
        continue
      }
      if (preference.action === 'delete') {
        if (!previous || deleted !== undefined) throw new Error('Preference sync invalid prompt archive')
        state.deletedPrompts[key] = revision
        const draft = state.conflicts[key]?.local ?? pending?.preference ?? frozen?.preference
        if (!state.localOnlyPrompts[key] && draft && isPromptSyncRecord(draft)) state.localOnlyPrompts[key] = draft
      } else {
        if (deleted !== previous || preference.restoreRevision !== deleted)
          throw new Error('Preference sync restore does not match the current prompt archive')
        delete state.deletedPrompts[key]
        delete state.promptRestoreBases[key]
      }
      delete state.pending[key]
      if (frozen) clearFrozenSyncEdit(state, key)
      state.revisions[key] = revision
      state.promptsAtSchema18[key] = true
      if (state.prompts[key] === 'blocked' && preference.action === 'restore') {
        const conflict = state.conflicts[key]
        if (conflict) state.conflicts[key] = { ...conflict, remote: { key, value: preference.value } }
      }
      if (state.prompts[key] !== 'removed' && state.prompts[key] !== 'blocked') {
        if (preference.action === 'restore') {
          const draft = state.localOnlyPrompts[key]
          delete state.localOnlyPrompts[key]
          delete state.conflicts[key]
          if (draft && !isEqual(draft.value, preference.value))
            state.conflicts[key] = { local: draft, remote: { key, value: preference.value } }
        }
        visible.set(key, preference)
      }
      continue
    }
    if (isPromptSyncRecord(preference)) {
      const { key } = preference
      if (state.purgedPrompts[key] !== undefined) throw new Error('Preference sync prompt was permanently deleted')
      if (state.deletedPrompts[key] !== undefined) throw new Error('Preference sync prompt is archived')
      if (schemaVersion === PROMPT_LIFECYCLE_SCHEMA_VERSION) state.promptsAtSchema18[key] = true
      else if (schemaVersion !== undefined && state.promptsAtSchema18[key])
        throw new Error('Preference sync cannot downgrade a prompt record')
      const writing = pending?.preference ?? frozen?.preference
      if (writing && isPromptLifecycleSyncRecord(writing) && writing.action === 'delete' && !ownOperation) {
        // An intervening content edit belongs to the history before the requested archive.
        state.promptRestoreBases[key] = preference
        state.pending[key] = { preference: writing, baseRevision: revision }
        state.revisions[key] = revision
        if (frozen) clearFrozenSyncEdit(state, key)
        continue
      }
    }
    if (
      !acceptImportedEntity(state, preference, ownOperation) ||
      !acceptImportedDefinition(state, preference, ownOperation) ||
      !acceptImportedPrompt(state, preference, ownOperation)
    ) {
      if (frozen) clearFrozenSyncEdit(state, key)
      state.revisions[key] = revision
      visible.delete(key)
      continue
    }
    const choiceKey = localOnlyPreferenceKey.safeParse(key).data
    if (choiceKey && state.localOnlyChoices[choiceKey]) {
      state.localOnlyChoices[choiceKey] = { remote: syncPreferenceRecord.parse(preference) }
      if (frozen) clearFrozenSyncEdit(state, key)
      state.revisions[key] = revision
      visible.delete(key)
      continue
    }
    const group = isGroupSyncRecord(preference) ? preference : null
    const groupAction = group ? getGroupSyncAction(group) : undefined
    if (group) {
      const deletedRevision = state.deletedAssistantGroups[group.key]
      if (groupAction === 'restore') {
        if (group.value.restoreRevision !== deletedRevision || deletedRevision !== previous)
          throw new Error('Preference sync restore does not match the current group deletion')
        delete state.deletedAssistantGroups[group.key]
      } else {
        if (deletedRevision !== undefined) throw new Error('Preference sync group was deleted')
        if (groupAction === 'delete') {
          if (!previous) throw new Error('Preference sync cannot delete an unpublished group')
          state.deletedAssistantGroups[group.key] = revision
        }
      }
    }
    const providerLifecycle = isProviderLifecycleSyncRecord(preference) ? preference : null
    const modelLifecycle = isModelLifecycleSyncRecord(preference) ? preference : null
    const previousProvider = providerLifecycle || isProviderSyncRecord(preference) ? visible.get(key) : undefined
    const lifecycle = providerLifecycle ?? modelLifecycle
    if (lifecycle) {
      if (modelLifecycle && modelLifecycle.action !== 'restore') delete state.deferredModelRestores[modelLifecycle.key]
      const previousModel = visible.get(lifecycle.key)
      if (modelLifecycle && previousModel && isModelSyncRecord(previousModel)) {
        const deferred = state.deferredModels[modelLifecycle.key]
        state.deferredModels[modelLifecycle.key] = deferred
          ? overlayModelConfiguration(deferred, previousModel)
          : previousModel
      }
      const maps = lifecycleStateFor(state, lifecycle)
      const { key } = lifecycle
      const mapKey = maps.key
      const deletedRevision = maps.deleted[mapKey]
      const purgedRevision = maps.purged[mapKey]
      if (lifecycle.action === 'purge') {
        if (!previous) throw new Error('Preference sync cannot permanently delete an unpublished entity')
        if (deletedRevision === undefined) throw new Error('Preference sync permanently deletes only trashed entities')
        if (purgedRevision !== undefined) throw new Error('Preference sync entity was permanently deleted')
        const localDraft = state.conflicts[mapKey]?.local ?? pending?.preference ?? frozen?.preference
        maps.purged[mapKey] = revision
        delete maps.deleted[mapKey]
        delete maps.needsRebind[mapKey]
        delete state.restoreFollowUps[mapKey]
        delete state.purgeFollowUps[mapKey]
        purgeLifecycleRelatedState(state, lifecycle)
        delete state.conflicts[mapKey]
        if (
          localDraft &&
          localDraft.key === key &&
          !isProviderLifecycleSyncRecord(localDraft) &&
          !isModelLifecycleSyncRecord(localDraft)
        ) {
          state.conflicts[mapKey] = createSyncConflict(state, localDraft, preference)
        }
        if (frozen) clearFrozenSyncEdit(state, key)
        state.revisions[mapKey] = revision
        visible.set(key, preference)
        continue
      }
      if (purgedRevision !== undefined) throw new Error('Preference sync entity was permanently deleted')
      if (lifecycle.action === 'delete') {
        if (!previous) throw new Error('Preference sync cannot delete an unpublished entity')
        if (deletedRevision !== undefined) throw new Error('Preference sync entity was already deleted')
        maps.deleted[mapKey] = revision
        delete maps.needsRebind[mapKey]
      } else {
        if (
          lifecycle.restoreRevision !== deletedRevision ||
          deletedRevision === undefined ||
          previous < deletedRevision
        )
          throw new Error('Preference sync restore does not match the current entity deletion')
        delete maps.deleted[mapKey]
        if (ownOperation) delete maps.needsRebind[mapKey]
        else maps.needsRebind[mapKey] = true
      }
    }
    const binding = isPromptBindingSyncRecord(preference) ? preference : null
    if (binding) {
      state.confirmedPromptBindings[binding.key] = binding.value !== null
      if (binding.value === null) delete state.deferredPromptBindings[binding.key]
    }
    const conflict = state.conflicts[key]
    if (isPromptOrderSyncRecord(preference)) state.promptOrders[preference.key] = preference
    const previousGeneration = isAssistantGenerationSyncRecord(preference)
      ? state.assistantGeneration[preference.key]
      : undefined
    if (isAssistantGenerationSyncRecord(preference)) state.assistantGeneration[preference.key] = preference.value
    const generationBase = isAssistantGenerationSyncRecord(preference)
      ? { generationBase: conflict?.generationBase ?? previousGeneration ?? {} }
      : {}
    const preferenceKey = preferenceSyncKey.safeParse(key).data
    let local =
      (isPromptSyncRecord(preference) ? state.localOnlyPrompts[preference.key] : undefined) ??
      conflict?.local ??
      pending?.preference ??
      frozen?.preference ??
      (preferenceKey ? state.unassociatedPreferences[preferenceKey] : undefined)
    if (preferenceKey) delete state.unassociatedPreferences[preferenceKey]
    let remote = preference
    if (isModelSyncRecord(preference) && local && isModelSyncRecord(local)) {
      if (conflict && isModelSyncRecord(conflict.remote)) {
        remote = overlayModelConfiguration(conflict.remote, preference)
      }
      if (frozen && frozen.operationId !== operationId && isModelSyncRecord(frozen.preference)) {
        local = overlayModelConfiguration(frozen.preference, local)
      }
    }
    if (isPresetModelSyncRecord(preference) && local && isPresetModelSyncRecord(local)) {
      const previousRemote = conflict?.remote ?? state.deferredPresetModels[preference.key]
      if (previousRemote && isPresetModelSyncRecord(previousRemote))
        remote = overlayPresetModelOverrides(previousRemote, preference)
      if (frozen && frozen.operationId !== operationId && isPresetModelSyncRecord(frozen.preference))
        local = overlayPresetModelOverrides(frozen.preference, local)
    }
    if (frozen?.operationId === operationId) {
      if (pending) pending.baseRevision = revision
      if (frozen.recovered && (!pending || pending.recovered)) visible.set(key, preference)
    } else if (local && syncRecordEquivalent(local, remote)) {
      // Both devices reached the same value, so there is nothing left to publish.
      delete state.pending[key]
      delete state.conflicts[key]
      if (isPresetModelSyncRecord(remote)) delete state.deferredPresetModels[remote.key]
      if (recovered) visible.set(key, preference)
    } else if (local && recovered) {
      state.conflicts[key] = { ...createSyncConflict(state, local, remote), ...generationBase }
      delete state.pending[key]
      visible.set(key, remote)
    } else if (local) {
      const mergedGeneration =
        !conflict && isAssistantGenerationSyncRecord(local) && isAssistantGenerationSyncRecord(remote)
          ? mergeAssistantGeneration(previousGeneration, local.value, remote.value)
          : undefined
      if (mergedGeneration && isAssistantGenerationSyncRecord(remote)) {
        if (isEqual(mergedGeneration, remote.value)) delete state.pending[key]
        else state.pending[key] = { preference: { ...remote, value: mergedGeneration }, baseRevision: revision }
        visible.set(key, { ...remote, value: mergedGeneration })
      } else if (
        !conflict &&
        isModelSyncRecord(local) &&
        isModelSyncRecord(remote) &&
        state.models[local.key] === 'linked' &&
        isEqual(overlayModelConfiguration(local, remote).value, overlayModelConfiguration(remote, local).value)
      ) {
        // The core and overlapping fields agree. Keep only the local patch queued.
        if (isEqual(overlayModelConfiguration(local, remote).value, remote.value)) delete state.pending[key]
        else state.pending[key] = { preference: local, baseRevision: revision }
        visible.set(key, remote)
      } else if (
        !conflict &&
        isPresetModelSyncRecord(local) &&
        isPresetModelSyncRecord(remote) &&
        isEqual(overlayPresetModelOverrides(local, remote).value, overlayPresetModelOverrides(remote, local).value)
      ) {
        state.pending[key] = { preference: local, baseRevision: revision }
        visible.set(key, remote)
      } else if (binding && isPromptBindingSyncRecord(local) && local.value === null) {
        // A reorder from another device cannot cancel a local detach.
        state.pending[key] = { preference: local, baseRevision: revision }
        delete state.conflicts[key]
        visible.delete(key)
      } else {
        state.conflicts[key] = { ...createSyncConflict(state, local, remote), ...generationBase }
        delete state.pending[key]
        if (isPresetModelSyncRecord(remote)) delete state.deferredPresetModels[remote.key]
        // Sort order can converge without discarding the local layout saved above.
        if (binding?.value === null || isGroupOrderSyncRecord(preference) || isPromptOrderSyncRecord(preference))
          visible.set(key, preference)
        else visible.delete(key)
      }
    } else {
      visible.set(key, preference)
    }
    if (group) {
      const staleDelete = local && isGroupSyncRecord(local) && local.value.deleted
      // A concurrent rename requires a new delete confirmation against the displayed revision.
      if (groupAction || staleDelete) visible.set(key, preference)
      if (
        groupAction === 'restore' &&
        (frozen?.operationId === operationId || isEqual(pending?.preference.value, preference.value))
      ) {
        delete state.conflicts[key]
      }
    }
    if (frozen) clearFrozenSyncEdit(state, key)
    state.revisions[key] = revision
    // A lifecycle boundary must project both the definition and the archive or restore.
    if (
      previousProvider &&
      visible.get(key) === preference &&
      (isProviderLifecycleSyncRecord(previousProvider) || (providerLifecycle && isProviderSyncRecord(previousProvider)))
    ) {
      providerHistory.push(previousProvider)
    }
    if (
      modelLifecycle?.action === 'restore' &&
      modelLifecycle.restoreRevision !== undefined &&
      visible.get(key) === preference
    )
      state.deferredModelRestores[modelLifecycle.key] = modelLifecycle.restoreRevision
    if (lifecycle?.action === 'restore' && ownOperation) {
      const followUp = state.restoreFollowUps[key]
      if (followUp && followUp.key === key && !state.pending[key] && !state.conflicts[key]) {
        delete state.restoreFollowUps[key]
        state.pending[key] = { preference: followUp, baseRevision: revision }
      }
    }
    if (lifecycle?.action === 'delete' && state.purgeFollowUps[key] && !state.pending[key] && !state.conflicts[key]) {
      const purge = providerLifecycle
        ? syncProviderLifecycle.safeParse({ key, value: null, action: 'purge' })
        : syncModelLifecycle.safeParse({ key, value: null, action: 'purge' })
      if (purge.success) {
        delete state.purgeFollowUps[key]
        if (providerLifecycle) state.providers[providerLifecycle.key] = 'removed'
        else if (modelLifecycle) state.models[modelLifecycle.key] = 'removed'
        state.pending[key] = { preference: purge.data, baseRevision: revision }
      }
    }
  }
  return [...providerHistory, ...visible.values()]
}

export function mergeAssistantGeneration(
  previous: SyncAssistantGeneration['value'] | undefined,
  local: SyncAssistantGeneration['value'],
  remote: SyncAssistantGeneration['value'],
  choice?: 'local' | 'remote'
): SyncAssistantGeneration['value'] | undefined {
  const value = { ...remote }
  for (const field of AssistantGenerationFieldsSchema.keyof().options) {
    if (isEqual(previous?.[field], local[field]) || !Object.hasOwn(local, field)) continue
    const diverged = !isEqual(remote[field], previous?.[field]) && !isEqual(local[field], remote[field])
    if (diverged && !choice) return
    if (!diverged || choice === 'local') Object.assign(value, { [field]: local[field] })
  }
  return value
}
