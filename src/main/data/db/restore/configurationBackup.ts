import { eq, sql } from 'drizzle-orm'
import { omit } from 'es-toolkit'
import * as z from 'zod'

import { AgentConfigurationSchema, AgentTypeSchema } from '@shared/data/api/schemas/agents'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import { AssistantSettingsSchema } from '@shared/data/types/assistant'
import {
  CustomParametersSchema,
  ENDPOINT_TYPE,
  MODALITY,
  MODEL_CAPABILITY,
  objectValues,
  ParameterSupportDbSchema,
  ReasoningConfigSchema,
  RuntimeModelPricingSchema
} from '@shared/data/types/model'
import { PromptBindingTargetTypeSchema, PromptVisibilitySchema } from '@shared/data/types/prompt'
import {
  ApiKeyEntrySchema,
  AuthConfigSchema,
  EndpointConfigOverrideSchema,
  ProviderSettingsSchema
} from '@shared/data/types/provider'
import type { AppEdition } from '@shared/types/appEdition'
import { BACKUP_CONFIGURATION_CONFLICT, BACKUP_CONFIGURATION_INVALID } from '@shared/types/backup'

import { agentTable } from '../schemas/agent'
import { assistantTable } from '../schemas/assistant'
import { groupTable } from '../schemas/group'
import { preferenceTable } from '../schemas/preference'
import { promptBindingTable, promptTable } from '../schemas/prompt'
import { translateLanguageTable } from '../schemas/translateLanguage'
import { userModelTable } from '../schemas/userModel'
import { userProviderTable } from '../schemas/userProvider'
import type { DbOrTx } from '../types'
import type { AppliedMigration } from './appliedChain'

// New preferences stay local until reviewed for portability, consent and device permissions.
type PreferenceKey = keyof typeof DefaultPreferences.default
export const CONFIGURATION_PREFERENCE_KEYS: readonly PreferenceKey[] = Object.freeze([
  'agent.commit_attribution.enabled',
  'agent.details.sections',
  'agent.icon_type',
  'agent.input.suggestions.enabled',
  'agent.input.toolbar.pinned_tools',
  'agent.language',
  'agent.session.display_mode',
  'agent.session.hidden_filters',
  'agent.session.panel_hidden_filters',
  'agent.session.position',
  'agent.session.show',
  'agent.session.sort',
  'agent.workbench.config',
  'app.browser.auto_open_panel',
  'app.browser.open_links_in_browser',
  'app.browser.start_page.custom_url',
  'app.browser.start_page.mode',
  'app.developer_mode.enabled',
  'app.dist.auto_update.enabled',
  'app.dist.test_plan.channel',
  'app.dist.test_plan.enabled',
  'app.language',
  'app.logs.retention_days',
  'app.notification.assistant.enabled',
  'app.notification.backup.enabled',
  'app.notification.center.official.enabled',
  'app.notification.center.system.enabled',
  'app.notification.center.usage.enabled',
  'app.notification.completion_sound.enabled',
  'app.notification.daily_budget.threshold',
  'app.notification.daily_budget.tokens',
  'app.notification.knowledge.enabled',
  'app.notification.mini_app.enabled',
  'app.notification.update.enabled',
  'app.notification.usage.os.enabled',
  'app.power.prevent_sleep_when_busy',
  'app.spell_check.enabled',
  'app.spell_check.languages',
  'app.tray.enabled',
  'app.tray.on_close',
  'app.tray.on_launch',
  'app.use_system_title_bar',
  'app.zoom_factor',
  'assistant.archive.related_topics',
  'assistant.icon_type',
  'assistant.tab.sort_type',
  'chat.code.collapsible',
  'chat.code.editor.autocompletion',
  'chat.code.editor.enabled',
  'chat.code.editor.fold_gutter',
  'chat.code.editor.highlight_active_line',
  'chat.code.editor.keymap',
  'chat.code.editor.theme_dark',
  'chat.code.editor.theme_light',
  'chat.code.execution.enabled',
  'chat.code.execution.timeout_minutes',
  'chat.code.fancy_block',
  'chat.code.html_artifact.default_view',
  'chat.code.image_tools',
  'chat.code.preview.theme_dark',
  'chat.code.preview.theme_light',
  'chat.code.show_line_numbers',
  'chat.code.viewer.theme_dark',
  'chat.code.viewer.theme_light',
  'chat.code.wrappable',
  'chat.context_settings.compress.enabled',
  'chat.context_settings.compress.model_id',
  'chat.context_settings.compress.threshold_percent',
  'chat.context_settings.enabled',
  'chat.context_settings.max_messages',
  'chat.context_settings.truncate_threshold',
  'chat.default_model_id',
  'chat.gen_ui.enabled',
  'chat.input.context_usage_format',
  'chat.input.newline_shortcut',
  'chat.input.paste_long_text_as_file',
  'chat.input.paste_long_text_threshold',
  'chat.input.send_message_shortcut',
  'chat.input.show_estimated_tokens',
  'chat.input.steer_shortcut',
  'chat.input.toolbar.pinned_tools',
  'chat.input.translate.auto_translate_with_space',
  'chat.input.translate.show_confirm',
  'chat.input.translate.target_language',
  'chat.message.confirm_delete',
  'chat.message.confirm_regenerate',
  'chat.message.font',
  'chat.message.font_size',
  'chat.message.keep_intermediate_text',
  'chat.message.math.single_dollar',
  'chat.message.multi_model.fold_display_mode',
  'chat.message.multi_model.grid_columns',
  'chat.message.multi_model.grid_popover_trigger',
  'chat.message.multi_model.style',
  'chat.message.navigation_mode',
  'chat.message.render_as_markdown',
  'chat.message.scroll_to_bottom_on_send',
  'chat.message.show_divider',
  'chat.message.show_outline',
  'chat.message.style',
  'chat.message.thought.auto_collapse',
  'chat.message.user_content.default_expanded',
  'chat.narrow_mode',
  'chat.narrow_mode.resizable',
  'chat.retry.backoff_enabled',
  'chat.retry.enabled',
  'chat.retry.fallback_model_ids',
  'chat.retry.max_attempts',
  'chat.topics.sort',
  'chat.web_search.compression.cutoff_limit',
  'chat.web_search.compression.method',
  'chat.web_search.default_fetch_urls_provider',
  'chat.web_search.default_search_keywords_provider',
  'chat.web_search.exclude_domains',
  'chat.web_search.max_results',
  'chat.web_search.model_tools_preferred',
  'chat.web_search.provider_overrides',
  'data.backup.general.skip_backup_file',
  'data.export.markdown.exclude_citations',
  'data.export.markdown.force_dollar_math',
  'data.export.markdown.show_model_name',
  'data.export.markdown.show_model_provider',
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
  'data.trash.retention_days',
  'feature.agent.file_pane.auto_save',
  'feature.agent.file_pane.indent_guides',
  'feature.agent.file_pane.scroll_past_end',
  'feature.agent.file_pane.show_whitespace',
  'feature.agent.file_pane.tab_indent',
  'feature.agent.file_pane.tab_size',
  'feature.agent.file_pane.tree_position',
  'feature.agent.file_pane.word_wrap',
  'feature.agent.terminal.cursor_blink',
  'feature.agent.terminal.cursor_style',
  'feature.binary.tools',
  'feature.code_cli.agent_order',
  'feature.code_cli.configs',
  'feature.file_processing.default_document_to_markdown',
  'feature.file_processing.default_image_to_text',
  'feature.file_processing.overrides',
  'feature.local_model.hardware_acceleration.enabled',
  'feature.mini_app.check_updates_on_open',
  'feature.mini_app.max_keep_alive',
  'feature.mini_app.open_link_external',
  'feature.mini_app.region',
  'feature.notes.default_edit_mode',
  'feature.notes.default_view_mode',
  'feature.notes.font_family',
  'feature.notes.font_size',
  'feature.notes.full_width',
  'feature.notes.line_breaks',
  'feature.notes.show_tab_status',
  'feature.notes.show_table_of_contents',
  'feature.notes.show_workspace',
  'feature.notes.sort_type',
  'feature.openclaw.gateway_port',
  'feature.openclaw.selected_model_id',
  'feature.paintings.default_model_id',
  'feature.paintings.default_provider',
  'feature.quick_assistant.assistant_id',
  'feature.quick_assistant.click_tray_to_show',
  'feature.quick_assistant.enabled',
  'feature.quick_assistant.model_id',
  'feature.quick_assistant.read_clipboard_at_startup',
  'feature.screenshot.auto_ocr',
  'feature.screenshot.enabled',
  'feature.selection.action_items',
  'feature.selection.action_window_opacity',
  'feature.selection.auto_close',
  'feature.selection.auto_pin',
  'feature.selection.compact',
  'feature.selection.enabled',
  'feature.selection.filter_list',
  'feature.selection.filter_mode',
  'feature.selection.follow_toolbar',
  'feature.selection.remember_win_size',
  'feature.selection.trigger_mode',
  'feature.translate.action.alter_lang',
  'feature.translate.action.preferred_lang',
  'feature.translate.auto_detection_method',
  'feature.translate.enable_temperature',
  'feature.translate.enable_top_p',
  'feature.translate.mini_window.target_lang',
  'feature.translate.model_id',
  'feature.translate.model_prompt',
  'feature.translate.page.auto_copy',
  'feature.translate.page.bidirectional_enabled',
  'feature.translate.page.bidirectional_pair',
  'feature.translate.page.enable_markdown',
  'feature.translate.page.scroll_sync',
  'feature.translate.page.source_language',
  'feature.translate.page.target_language',
  'feature.translate.reasoning_effort',
  'feature.translate.temperature',
  'feature.translate.top_p',
  'feature.voice.auto_read.enabled',
  'feature.voice.dictation.hold_shortcut',
  'feature.voice.dictation.mouse_hold_enabled',
  'feature.voice.dictation.toggle_shortcut',
  'feature.voice.recognition.language',
  'feature.voice.recognition.model_id',
  'feature.voice.speech.language',
  'feature.voice.speech.model_id',
  'feature.voice.speech.speed',
  'feature.voice.speech.voice_id',
  'image.retry.max_attempts',
  'menu.presentation_mode',
  'shortcut.agent.workbench.new_tab',
  'shortcut.agent.workbench.open_browser',
  'shortcut.agent.workbench.open_changes',
  'shortcut.agent.workbench.open_files',
  'shortcut.agent.workbench.open_terminal',
  'shortcut.agent.workbench.open_trace',
  'shortcut.agent.workbench.toggle_bottom',
  'shortcut.agent.workspace.open',
  'shortcut.app.fullscreen.exit',
  'shortcut.app.print',
  'shortcut.app.search',
  'shortcut.app.settings.open',
  'shortcut.app.sidebar.open_1',
  'shortcut.app.sidebar.open_2',
  'shortcut.app.sidebar.open_3',
  'shortcut.app.sidebar.open_4',
  'shortcut.app.sidebar.open_5',
  'shortcut.app.sidebar.open_6',
  'shortcut.app.sidebar.open_7',
  'shortcut.app.sidebar.open_8',
  'shortcut.app.sidebar.open_9',
  'shortcut.app.sidebar.toggle',
  'shortcut.app.window.close',
  'shortcut.app.window.show',
  'shortcut.app.zoom.in',
  'shortcut.app.zoom.out',
  'shortcut.app.zoom.reset',
  'shortcut.assistant.next',
  'shortcut.assistant.prev',
  'shortcut.chat.context.toggle_new',
  'shortcut.chat.input.focus',
  'shortcut.chat.message.copy_last',
  'shortcut.chat.message.edit_last_user',
  'shortcut.chat.message.quote_selection',
  'shortcut.chat.message.search',
  'shortcut.chat.model.select',
  'shortcut.quick_assistant.toggle',
  'shortcut.resource.delete_permanently',
  'shortcut.screenshot.capture',
  'shortcut.selection.capture_text',
  'shortcut.selection.toggle',
  'shortcut.tab.close',
  'shortcut.tab.next',
  'shortcut.tab.open_1',
  'shortcut.tab.open_2',
  'shortcut.tab.open_3',
  'shortcut.tab.open_4',
  'shortcut.tab.open_5',
  'shortcut.tab.open_6',
  'shortcut.tab.open_7',
  'shortcut.tab.open_8',
  'shortcut.tab.open_9',
  'shortcut.tab.prev',
  'shortcut.topic.clear_messages',
  'shortcut.topic.create',
  'shortcut.topic.next',
  'shortcut.topic.prev',
  'shortcut.topic.rename',
  'shortcut.topic.sidebar.toggle',
  'topic.naming.enabled',
  'topic.naming_prompt',
  'topic.tab.display_mode',
  'topic.tab.position',
  'topic.tab.show',
  'ui.custom_css',
  'ui.launchpad.app_order',
  'ui.marketplace.skill_sources',
  'ui.navbar.position',
  'ui.tabs.connected',
  'ui.theme_mode',
  'ui.theme_user.code_font_family',
  'ui.theme_user.color_primary',
  'ui.theme_user.font_family',
  'ui.window_style'
] as const satisfies readonly PreferenceKey[])

const agentConfigurationSchema = AgentConfigurationSchema.pick({
  avatar: true,
  permission_mode: true,
  reasoning_effort: true,
  service_tier: true,
  env_vars: true,
  language: true
}).strict()
const agentConfigurationKeys = Object.freeze(Object.keys(agentConfigurationSchema.shape))
const text = z.string()
const timestamp = z.number().int().nonnegative()
const timestamps = { createdAt: timestamp, updatedAt: timestamp }
const endpoint = z.enum(objectValues(ENDPOINT_TYPE))

// Validate existing JSON contracts without stripping extension fields or applying defaults.
const storedJson = <S extends z.ZodType>(schema: S) => z.custom<z.infer<S>>((value) => schema.safeParse(value).success)

// Format 1's frozen field allowlist. Adding a DB column never adds an exported field.
export const CONFIGURATION_ROW_SCHEMAS = Object.freeze({
  user_provider: z.strictObject({
    providerId: text,
    presetProviderId: text.nullable(),
    name: text,
    logoKey: text.nullable(),
    endpointConfigs: storedJson(
      z.partialRecord(endpoint, EndpointConfigOverrideSchema.extend({ adapterFamily: text.optional() }))
    ).nullable(),
    defaultChatEndpoint: endpoint.nullable(),
    apiKeys: storedJson(z.array(ApiKeyEntrySchema)).nullable(),
    authConfig: storedJson(AuthConfigSchema).nullable(),
    providerSettings: storedJson(ProviderSettingsSchema).nullable(),
    isEnabled: z.boolean(),
    orderKey: text,
    ...timestamps
  }),
  user_model: z.strictObject({
    id: text,
    providerId: text,
    modelId: text,
    presetModelId: text.nullable(),
    name: text.nullable(),
    description: text.nullable(),
    group: text.nullable(),
    capabilities: z.array(z.enum(objectValues(MODEL_CAPABILITY))).nullable(),
    inputModalities: z.array(z.enum(objectValues(MODALITY))).nullable(),
    inputModalitiesExplicit: z.boolean(),
    outputModalities: z.array(z.enum(objectValues(MODALITY))).nullable(),
    endpointTypes: z.array(endpoint).nullable(),
    contextWindow: z.number().int().nullable(),
    maxInputTokens: z.number().int().nullable(),
    maxOutputTokens: z.number().int().nullable(),
    supportsStreaming: z.boolean().nullable(),
    reasoning: storedJson(ReasoningConfigSchema).nullable(),
    parameters: storedJson(ParameterSupportDbSchema).nullable(),
    pricing: storedJson(RuntimeModelPricingSchema).nullable(),
    customParameters: storedJson(CustomParametersSchema).nullable(),
    isEnabled: z.boolean(),
    isHidden: z.boolean(),
    isDeprecated: z.boolean(),
    orderKey: text,
    notes: text.nullable(),
    ...timestamps
  }),
  assistant: z.strictObject({
    id: text,
    name: text,
    prompt: text,
    emoji: text,
    description: text,
    modelId: text.nullable(),
    groupId: text.nullable(),
    settings: storedJson(AssistantSettingsSchema),
    orderKey: text,
    ...timestamps,
    deletedAt: timestamp.nullable()
  }),
  agent: z.strictObject({
    id: text,
    type: AgentTypeSchema,
    name: text,
    description: text,
    instructions: text,
    model: text.nullable(),
    planModel: text.nullable(),
    smallModel: text.nullable(),
    disabledTools: z.array(text),
    configuration: storedJson(agentConfigurationSchema),
    orderKey: text,
    ...timestamps,
    deletedAt: timestamp.nullable()
  }),
  preference: z.strictObject({ scope: z.literal('default'), key: text, value: storedJson(z.json()) }),
  group: z.strictObject({ id: text, entityType: z.literal('assistant'), name: text, orderKey: text, ...timestamps }),
  prompt: z.strictObject({
    id: text,
    title: text,
    content: text,
    visibility: PromptVisibilitySchema,
    orderKey: text,
    ...timestamps
  }),
  prompt_binding: z.strictObject({
    promptId: text,
    targetType: PromptBindingTargetTypeSchema,
    targetId: text,
    orderKey: text,
    ...timestamps
  }),
  translate_language: z.strictObject({ langCode: text, value: text, emoji: text, ...timestamps })
})

const payloadSchema = z.strictObject({
  formatVersion: z.literal(1),
  edition: z.enum(['global', 'cn']),
  migrationChain: z.array(z.strictObject({ folderMillis: timestamp, hash: text.min(1) })).min(1),
  tables: z.strictObject({
    user_provider: z.array(CONFIGURATION_ROW_SCHEMAS.user_provider),
    user_model: z.array(CONFIGURATION_ROW_SCHEMAS.user_model),
    assistant: z.array(CONFIGURATION_ROW_SCHEMAS.assistant),
    agent: z.array(CONFIGURATION_ROW_SCHEMAS.agent),
    preference: z.array(CONFIGURATION_ROW_SCHEMAS.preference),
    group: z.array(CONFIGURATION_ROW_SCHEMAS.group),
    prompt: z.array(CONFIGURATION_ROW_SCHEMAS.prompt),
    prompt_binding: z.array(CONFIGURATION_ROW_SCHEMAS.prompt_binding),
    translate_language: z.array(CONFIGURATION_ROW_SCHEMAS.translate_language)
  })
})
export type ConfigurationPayload = z.infer<typeof payloadSchema>

function invalid(reason: string): never {
  throw new Error(`${BACKUP_CONFIGURATION_INVALID}: ${reason}`)
}

export function readConfigurationMigrationChain(db: DbOrTx): AppliedMigration[] {
  return db.all<{ folderMillis: number; hash: string }>(
    sql`SELECT created_at AS folderMillis, hash FROM __drizzle_migrations ORDER BY created_at`
  )
}

export function validateConfigurationPayload(raw: unknown): ConfigurationPayload {
  try {
    return parseConfigurationPayload(raw)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(BACKUP_CONFIGURATION_INVALID)) throw error
    invalid('Malformed configuration JSON')
  }
}

function parseConfigurationPayload(raw: unknown): ConfigurationPayload {
  if (!z.json().safeParse(raw).success) invalid('Non-finite or non-JSON value')
  const parsed = payloadSchema.safeParse(raw)
  if (!parsed.success) invalid('Unexpected section, field or field type')
  const payload = parsed.data
  const tables = payload.tables
  const identities = {
    user_provider: tables.user_provider.map((row) => row.providerId),
    user_model: tables.user_model.map((row) => row.id),
    assistant: tables.assistant.map((row) => row.id),
    agent: tables.agent.map((row) => row.id),
    preference: tables.preference.map((row) => row.key),
    group: tables.group.map((row) => row.id),
    prompt: tables.prompt.map((row) => row.id),
    prompt_binding: tables.prompt_binding.map((row) => JSON.stringify([row.promptId, row.targetType, row.targetId])),
    translate_language: tables.translate_language.map((row) => row.langCode)
  }
  for (const [section, keys] of Object.entries(identities)) {
    if (new Set(keys).size !== keys.length) invalid(`Duplicate identity in ${section}`)
  }
  const preferenceKeys = new Set(identities.preference)
  if (
    preferenceKeys.size !== CONFIGURATION_PREFERENCE_KEYS.length ||
    !CONFIGURATION_PREFERENCE_KEYS.every((key) => preferenceKeys.has(key))
  )
    invalid('Incomplete preference key set')
  const providers = new Set(identities.user_provider)
  const models = new Set(identities.user_model)
  const groups = new Set(identities.group)
  const prompts = new Set(identities.prompt)
  const targets = { assistant: new Set(identities.assistant), agent: new Set(identities.agent) }
  const reference = (id: string | null, parents: Set<string>, section: string) => {
    if (id !== null && !parents.has(id)) invalid(`Unresolved reference in ${section}`)
  }
  for (const row of tables.user_model) {
    if (row.id !== `${row.providerId}::${row.modelId}`) invalid('Invalid user_model identity')
    if (
      row.presetModelId === null &&
      (row.name === null || row.capabilities === null || row.supportsStreaming === null)
    ) {
      invalid('Incomplete custom user_model')
    }
    reference(row.providerId, providers, 'user_model')
  }
  for (const row of tables.assistant) {
    reference(row.modelId, models, 'assistant')
    reference(row.groupId, groups, 'assistant')
  }
  for (const row of tables.agent) {
    for (const id of [row.model, row.planModel, row.smallModel]) reference(id, models, 'agent')
  }
  for (const row of tables.prompt_binding) {
    reference(row.promptId, prompts, 'prompt_binding')
    reference(row.targetId, targets[row.targetType], 'prompt_binding')
  }
  return payload
}

function project<T extends object>(row: T, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key as keyof T]]))
}

export function captureConfiguration(db: DbOrTx, edition: AppEdition): ConfigurationPayload {
  const preferences = new Map(
    db
      .select()
      .from(preferenceTable)
      .where(eq(preferenceTable.scope, 'default'))
      .all()
      .map((row) => [row.key, row.value])
  )
  const rows = {
    user_provider: db.select().from(userProviderTable).all(),
    user_model: db.select().from(userModelTable).all(),
    assistant: db.select().from(assistantTable).all(),
    agent: db
      .select()
      .from(agentTable)
      .all()
      .map((row) => ({
        ...row,
        configuration: project(row.configuration, agentConfigurationKeys)
      })),
    preference: CONFIGURATION_PREFERENCE_KEYS.map((key) => ({
      scope: 'default',
      key,
      value: preferences.has(key) ? preferences.get(key) : DefaultPreferences.default[key]
    })),
    group: db.select().from(groupTable).where(eq(groupTable.entityType, 'assistant')).all(),
    prompt: db.select().from(promptTable).all(),
    prompt_binding: db.select().from(promptBindingTable).all(),
    translate_language: db.select().from(translateLanguageTable).all()
  }
  const tables = Object.fromEntries(
    Object.entries(rows).map(([section, records]) => [
      section,
      records.map((row) => project(row, Object.keys(CONFIGURATION_ROW_SCHEMAS[section as keyof typeof rows].shape)))
    ])
  )
  return validateConfigurationPayload({
    formatVersion: 1,
    edition,
    migrationChain: readConfigurationMigrationChain(db),
    tables
  })
}

function updateFields<T extends { createdAt: number }>(row: T): Omit<T, 'createdAt'> {
  return omit(row, ['createdAt'])
}

export function applyConfigurationTx(tx: DbOrTx, payload: ConfigurationPayload): void {
  const { tables } = validateConfigurationPayload(payload)
  const agents = new Map(
    tx
      .select()
      .from(agentTable)
      .all()
      .map((row) => [row.id, row])
  )
  const groups = new Map(
    tx
      .select()
      .from(groupTable)
      .all()
      .map((row) => [row.id, row])
  )
  const models = tx.select().from(userModelTable).all()
  const modelsById = new Map(models.map((row) => [row.id, row]))
  const modelsByIdentity = new Map(models.map((row) => [JSON.stringify([row.providerId, row.modelId]), row.id]))
  for (const row of tables.agent) {
    if (agents.has(row.id) && agents.get(row.id)!.type !== row.type) {
      throw new Error(`${BACKUP_CONFIGURATION_CONFLICT}: agent runtime type collision`)
    }
  }
  for (const row of tables.group) {
    if (groups.has(row.id) && groups.get(row.id)!.entityType !== 'assistant') {
      throw new Error(`${BACKUP_CONFIGURATION_CONFLICT}: group entity type collision`)
    }
  }
  for (const row of tables.user_model) {
    const target = modelsById.get(row.id)
    const identity = modelsByIdentity.get(JSON.stringify([row.providerId, row.modelId]))
    if (
      (target && (target.providerId !== row.providerId || target.modelId !== row.modelId)) ||
      (identity !== undefined && identity !== row.id)
    ) {
      throw new Error(`${BACKUP_CONFIGURATION_CONFLICT}: user_model identity collision`)
    }
  }
  for (const row of tables.user_provider)
    tx.insert(userProviderTable)
      .values(row)
      .onConflictDoUpdate({ target: userProviderTable.providerId, set: updateFields(row) })
      .run()
  for (const row of tables.user_model)
    tx.insert(userModelTable)
      .values(row)
      .onConflictDoUpdate({ target: userModelTable.id, set: updateFields(row) })
      .run()
  for (const row of tables.group)
    tx.insert(groupTable)
      .values(row)
      .onConflictDoUpdate({ target: groupTable.id, set: updateFields(row) })
      .run()
  for (const row of tables.assistant) {
    const fields = omit(row, ['createdAt', 'deletedAt'])
    tx.insert(assistantTable).values(row).onConflictDoUpdate({ target: assistantTable.id, set: fields }).run()
  }
  for (const row of tables.agent) {
    const configuration = { ...agents.get(row.id)?.configuration }
    for (const key of agentConfigurationKeys) delete configuration[key]
    Object.assign(configuration, row.configuration)
    const fields = omit(row, ['createdAt', 'deletedAt'])
    tx.insert(agentTable)
      .values(row)
      .onConflictDoUpdate({ target: agentTable.id, set: { ...fields, configuration } })
      .run()
  }
  for (const row of tables.prompt)
    tx.insert(promptTable)
      .values(row)
      .onConflictDoUpdate({ target: promptTable.id, set: updateFields(row) })
      .run()
  for (const row of tables.prompt_binding)
    tx.insert(promptBindingTable)
      .values(row)
      .onConflictDoUpdate({
        target: [promptBindingTable.promptId, promptBindingTable.targetType, promptBindingTable.targetId],
        set: updateFields(row)
      })
      .run()
  for (const row of tables.translate_language)
    tx.insert(translateLanguageTable)
      .values(row)
      .onConflictDoUpdate({ target: translateLanguageTable.langCode, set: updateFields(row) })
      .run()
  for (const row of tables.preference)
    tx.insert(preferenceTable)
      .values(row)
      .onConflictDoUpdate({
        target: [preferenceTable.scope, preferenceTable.key],
        set: { value: row.value, updatedAt: Date.now() }
      })
      .run()
  if (tx.all(sql`PRAGMA foreign_key_check`).length)
    throw new Error(`${BACKUP_CONFIGURATION_CONFLICT}: Relational integrity check failed`)
  const targets = {
    assistant: new Set(
      tx
        .select({ id: assistantTable.id })
        .from(assistantTable)
        .all()
        .map((row) => row.id)
    ),
    agent: new Set(
      tx
        .select({ id: agentTable.id })
        .from(agentTable)
        .all()
        .map((row) => row.id)
    )
  }
  for (const row of tables.prompt_binding) {
    if (!targets[row.targetType].has(row.targetId)) {
      throw new Error(`${BACKUP_CONFIGURATION_CONFLICT}: prompt_binding target is missing after import`)
    }
  }
}
