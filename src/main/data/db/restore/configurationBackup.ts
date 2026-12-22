import { and, eq, sql } from 'drizzle-orm'
import { isPlainObject, omit } from 'es-toolkit'
import * as z from 'zod'

import { AgentConfigurationSchema, AgentTypeSchema } from '@shared/data/api/schemas/agents'
import { DefaultPreferences, type PreferenceSchemas } from '@shared/data/preference/preferenceSchemas'
import {
  FILE_PROCESSOR_FEATURES,
  FILE_PROCESSOR_IDS,
  SelectionFilterMode,
  SelectionTriggerMode,
  SIDEBAR_FAVORITES,
  ThemeMode,
  TranslateLangCodeSchema,
  UpgradeChannel,
  WEB_SEARCH_CAPABILITIES,
  WEB_SEARCH_PROVIDER_IDS
} from '@shared/data/preference/preferenceTypes'
import { AgentLanguageSchema } from '@shared/data/types/agentLanguage'
import { AssistantSettingsSchema } from '@shared/data/types/assistant'
import { AgentSessionShowConfigSchema, ConversationListSortSchema } from '@shared/data/types/conversationList'
import {
  CustomParametersSchema,
  ENDPOINT_TYPE,
  MODALITY,
  MODEL_CAPABILITY,
  objectValues,
  ParameterSupportDbSchema,
  ReasoningConfigSchema,
  RuntimeModelPricingSchema,
  UniqueModelIdSchema
} from '@shared/data/types/model'
import { PromptBindingTargetTypeSchema, PromptVisibilitySchema } from '@shared/data/types/prompt'
import {
  ApiKeyEntrySchema,
  AuthConfigSchema,
  EndpointConfigOverrideSchema,
  ProviderSettingsSchema
} from '@shared/data/types/provider'
import { ReasoningEffortOptionSchema } from '@shared/types/aiSdk'
import type { AppEdition } from '@shared/types/appEdition'
import { BACKUP_CONFIGURATION_CONFLICT, BACKUP_CONFIGURATION_INVALID } from '@shared/types/backup'
import { SelectionActionSchema } from '@shared/types/selection'
import { languageEnglishNameMap } from '@shared/utils/languages'
import { isShortcutBinding, type ShortcutBinding } from '@shared/utils/shortcut'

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

const text = z.string()
const shortcutBindingSchema = z.custom<ShortcutBinding>(isShortcutBinding)
const shortcutSchema = z.object({ binding: shortcutBindingSchema, enabled: z.boolean() })
// Pre-2.0 composer bindings are still read by normalizeComposerShortcut.
const legacyComposerShortcutSchema = z.enum(['Enter', 'Shift+Enter', 'Alt+Enter', 'Command+Enter', 'Ctrl+Enter'])
const composerShortcutSchema = z.union([shortcutBindingSchema, legacyComposerShortcutSchema])
const sessionFiltersSchema = z.array(
  z.enum(['ordinary', 'scheduled', 'channel', 'imported', 'active', 'needs-you', 'done', 'system', 'user'])
)
const cliProviderConfigSchema = z.object({
  modelId: UniqueModelIdSchema.nullable(),
  config: z.record(text, z.json()).optional(),
  sortIndex: z.number().optional()
})
const portableCodeCliToolStateSchema = z.strictObject({
  providers: z.record(text, cliProviderConfigSchema),
  current: text.nullable(),
  terminal: text.optional()
})
const portableCodeCliConfigsSchema = z.record(text, portableCodeCliToolStateSchema)

type PreferenceKey = keyof PreferenceSchemas['default']
type PortablePreferenceValue<K extends PreferenceKey> =
  | PreferenceSchemas['default'][K]
  | (K extends 'chat.input.send_message_shortcut' | 'chat.input.newline_shortcut' | 'chat.input.steer_shortcut'
      ? z.infer<typeof legacyComposerShortcutSchema>
      : never)

// New preferences stay local until reviewed for portability, consent and device permissions.
const CONFIGURATION_PREFERENCE_VALUE_SCHEMAS = Object.freeze({
  'agent.commit_attribution.enabled': z.boolean(),
  'agent.details.sections': z.array(z.object({ id: text, visible: z.boolean() })),
  'agent.icon_type': z.enum(['model', 'emoji', 'none']),
  'agent.input.suggestions.enabled': z.boolean(),
  'agent.input.toolbar.pinned_tools': z.array(text),
  'agent.language': AgentLanguageSchema.nullable(),
  'agent.session.display_mode': z.enum(['time', 'agent', 'workdir', 'status']),
  'agent.session.hidden_filters': sessionFiltersSchema,
  'agent.session.panel_hidden_filters': sessionFiltersSchema,
  'agent.session.position': z.enum(['left', 'right']),
  'agent.session.show': AgentSessionShowConfigSchema,
  'agent.session.sort': ConversationListSortSchema,
  'agent.workbench.config': z.object({
    order: z.array(text),
    pinnedIds: z.array(text),
    hiddenIds: z.array(text),
    dockPosition: z.enum(['right', 'bottom'])
  }),
  'app.browser.auto_open_panel': z.boolean(),
  'app.browser.open_links_in_browser': z.boolean(),
  'app.browser.start_page.custom_url': text,
  'app.browser.start_page.mode': z.enum(['blank', 'last', 'custom']),
  'app.developer_mode.enabled': z.boolean(),
  'app.dist.auto_update.enabled': z.boolean(),
  'app.dist.test_plan.channel': z.enum(UpgradeChannel),
  'app.dist.test_plan.enabled': z.boolean(),
  'app.language': z.enum(Object.keys(languageEnglishNameMap) as (keyof typeof languageEnglishNameMap)[]).nullable(),
  'app.logs.retention_days': z.number(),
  'app.notification.assistant.enabled': z.boolean(),
  'app.notification.backup.enabled': z.boolean(),
  'app.notification.center.official.enabled': z.boolean(),
  'app.notification.center.system.enabled': z.boolean(),
  'app.notification.center.usage.enabled': z.boolean(),
  'app.notification.completion_sound.enabled': z.boolean(),
  'app.notification.daily_budget.threshold': z.number(),
  'app.notification.daily_budget.tokens': z.number(),
  'app.notification.knowledge.enabled': z.boolean(),
  'app.notification.mini_app.enabled': z.boolean(),
  'app.notification.update.enabled': z.boolean(),
  'app.notification.usage.os.enabled': z.boolean(),
  'app.power.prevent_sleep_when_busy': z.boolean(),
  'app.spell_check.enabled': z.boolean(),
  'app.spell_check.languages': z.array(text),
  'app.tray.enabled': z.boolean(),
  'app.tray.on_close': z.boolean(),
  'app.tray.on_launch': z.boolean(),
  'app.use_system_title_bar': z.boolean(),
  'app.zoom_factor': z.number(),
  'assistant.archive.related_topics': z.boolean(),
  'assistant.icon_type': z.enum(['model', 'emoji', 'none']),
  'assistant.tab.sort_type': z.enum(['tags', 'list']),
  'chat.code.collapsible': z.boolean(),
  'chat.code.editor.autocompletion': z.boolean(),
  'chat.code.editor.enabled': z.boolean(),
  'chat.code.editor.fold_gutter': z.boolean(),
  'chat.code.editor.highlight_active_line': z.boolean(),
  'chat.code.editor.keymap': z.boolean(),
  'chat.code.editor.theme_dark': text,
  'chat.code.editor.theme_light': text,
  'chat.code.execution.enabled': z.boolean(),
  'chat.code.execution.timeout_minutes': z.number(),
  'chat.code.fancy_block': z.boolean(),
  'chat.code.html_artifact.default_view': z.enum(['preview', 'code']),
  'chat.code.image_tools': z.boolean(),
  'chat.code.preview.theme_dark': text,
  'chat.code.preview.theme_light': text,
  'chat.code.show_line_numbers': z.boolean(),
  'chat.code.viewer.theme_dark': text,
  'chat.code.viewer.theme_light': text,
  'chat.code.wrappable': z.boolean(),
  'chat.context_settings.compress.enabled': z.boolean(),
  'chat.context_settings.compress.model_id': text.nullable(),
  'chat.context_settings.compress.threshold_percent': z.number(),
  'chat.context_settings.enabled': z.boolean(),
  'chat.context_settings.max_messages': z.number().nullable(),
  'chat.context_settings.truncate_threshold': z.number(),
  'chat.default_model_id': text.nullable(),
  'chat.gen_ui.enabled': z.boolean(),
  'chat.input.context_usage_format': z.enum(['compact', 'exact']),
  'chat.input.newline_shortcut': composerShortcutSchema.nullable(),
  'chat.input.paste_long_text_as_file': z.boolean(),
  'chat.input.paste_long_text_threshold': z.number(),
  'chat.input.send_message_shortcut': composerShortcutSchema,
  'chat.input.show_estimated_tokens': z.boolean(),
  'chat.input.steer_shortcut': composerShortcutSchema.nullable(),
  'chat.input.toolbar.pinned_tools': z.array(text),
  'chat.input.translate.auto_translate_with_space': z.boolean(),
  'chat.input.translate.show_confirm': z.boolean(),
  'chat.input.translate.target_language': TranslateLangCodeSchema,
  'chat.message.confirm_delete': z.boolean(),
  'chat.message.confirm_regenerate': z.boolean(),
  'chat.message.font': text,
  'chat.message.font_size': z.number(),
  'chat.message.keep_intermediate_text': z.boolean(),
  'chat.message.math.single_dollar': z.boolean(),
  'chat.message.multi_model.fold_display_mode': z.enum(['expanded', 'compact']),
  'chat.message.multi_model.grid_columns': z.number(),
  'chat.message.multi_model.grid_popover_trigger': z.enum(['hover', 'click']),
  'chat.message.multi_model.style': z.enum(['horizontal', 'vertical', 'fold', 'grid']),
  'chat.message.navigation_mode': z.enum(['none', 'buttons', 'anchor']),
  'chat.message.render_as_markdown': z.boolean(),
  'chat.message.scroll_to_bottom_on_send': z.boolean(),
  'chat.message.show_divider': z.boolean(),
  'chat.message.show_outline': z.boolean(),
  'chat.message.style': z.enum(['plain', 'bubble']),
  'chat.message.thought.auto_collapse': z.boolean(),
  'chat.message.user_content.default_expanded': z.boolean(),
  'chat.narrow_mode': z.boolean(),
  'chat.narrow_mode.resizable': z.boolean(),
  'chat.retry.backoff_enabled': z.boolean(),
  'chat.retry.enabled': z.boolean(),
  'chat.retry.fallback_model_ids': z.array(UniqueModelIdSchema),
  'chat.retry.max_attempts': z.number(),
  'chat.topics.sort': ConversationListSortSchema,
  'chat.web_search.compression.cutoff_limit': z.number(),
  'chat.web_search.compression.method': z.enum(['none', 'cutoff']),
  'chat.web_search.default_fetch_urls_provider': z.enum(WEB_SEARCH_PROVIDER_IDS),
  'chat.web_search.default_search_keywords_provider': z.enum(WEB_SEARCH_PROVIDER_IDS),
  'chat.web_search.exclude_domains': z.array(text),
  'chat.web_search.max_results': z.number(),
  'chat.web_search.model_tools_preferred': z.boolean(),
  'chat.web_search.provider_overrides': z.partialRecord(
    z.enum(WEB_SEARCH_PROVIDER_IDS),
    z.object({
      apiKeys: z.array(text).optional(),
      capabilities: z.partialRecord(z.enum(WEB_SEARCH_CAPABILITIES), z.object({ apiHost: text.optional() })).optional(),
      engines: z.array(text).optional(),
      basicAuthUsername: text.optional(),
      basicAuthPassword: text.optional()
    })
  ),
  'data.backup.general.skip_backup_file': z.boolean(),
  'data.export.markdown.exclude_citations': z.boolean(),
  'data.export.markdown.force_dollar_math': z.boolean(),
  'data.export.markdown.show_model_name': z.boolean(),
  'data.export.markdown.show_model_provider': z.boolean(),
  'data.export.markdown.standardize_citations': z.boolean(),
  'data.export.markdown.use_topic_naming_for_message_title': z.boolean(),
  'data.export.menus.docx': z.boolean(),
  'data.export.menus.image': z.boolean(),
  'data.export.menus.joplin': z.boolean(),
  'data.export.menus.markdown': z.boolean(),
  'data.export.menus.markdown_reason': z.boolean(),
  'data.export.menus.notion': z.boolean(),
  'data.export.menus.obsidian': z.boolean(),
  'data.export.menus.plain_text': z.boolean(),
  'data.export.menus.siyuan': z.boolean(),
  'data.export.menus.yuque': z.boolean(),
  'feature.agent.file_pane.auto_save': z.boolean(),
  'feature.agent.file_pane.indent_guides': z.boolean(),
  'feature.agent.file_pane.scroll_past_end': z.boolean(),
  'feature.agent.file_pane.show_whitespace': z.boolean(),
  'feature.agent.file_pane.tab_indent': z.boolean(),
  'feature.agent.file_pane.tab_size': z.number(),
  'feature.agent.file_pane.tree_position': z.enum(['left', 'right']),
  'feature.agent.file_pane.word_wrap': z.boolean(),
  'feature.agent.terminal.cursor_blink': z.boolean(),
  'feature.agent.terminal.cursor_style': z.enum(['block', 'bar', 'underline']),
  'feature.binary.tools': z.array(z.object({ name: text, tool: text, requestedVersion: text.optional() })),
  'feature.code_cli.agent_order': z.array(text),
  'feature.code_cli.configs': portableCodeCliConfigsSchema,
  'feature.file_processing.default_document_to_markdown': z.enum(FILE_PROCESSOR_IDS).nullable(),
  'feature.file_processing.default_image_to_text': z.enum(FILE_PROCESSOR_IDS).nullable(),
  'feature.file_processing.overrides': z.partialRecord(
    z.enum(FILE_PROCESSOR_IDS),
    z.object({
      apiKeys: z.array(text).optional(),
      capabilities: z
        .partialRecord(
          z.enum(FILE_PROCESSOR_FEATURES),
          z.object({
            apiHost: text.optional(),
            modelId: text.optional(),
            formulaLevel: z.literal([0, 1, 2]).optional(),
            mergeCrossPageForms: z.boolean().optional()
          })
        )
        .optional(),
      options: z.object({ langs: z.array(text).optional() }).optional()
    })
  ),
  'feature.local_model.hardware_acceleration.enabled': z.boolean(),
  'feature.mini_app.check_updates_on_open': z.boolean(),
  'feature.mini_app.max_keep_alive': z.number(),
  'feature.mini_app.open_link_external': z.boolean(),
  'feature.mini_app.region': z.enum(['auto', 'CN', 'Global']),
  'feature.notes.default_edit_mode': text,
  'feature.notes.default_view_mode': text,
  'feature.notes.font_family': text,
  'feature.notes.font_size': z.number(),
  'feature.notes.full_width': z.boolean(),
  'feature.notes.line_breaks': z.boolean(),
  'feature.notes.show_tab_status': z.boolean(),
  'feature.notes.show_table_of_contents': z.boolean(),
  'feature.notes.show_workspace': z.boolean(),
  'feature.notes.sort_type': text,
  'feature.openclaw.gateway_port': z.number(),
  'feature.openclaw.selected_model_id': text.nullable(),
  'feature.paintings.default_model_id': text.nullable(),
  'feature.paintings.default_provider': text,
  'feature.quick_assistant.assistant_id': text,
  'feature.quick_assistant.click_tray_to_show': z.boolean(),
  'feature.quick_assistant.enabled': z.boolean(),
  'feature.quick_assistant.model_id': text.nullable(),
  'feature.quick_assistant.read_clipboard_at_startup': z.boolean(),
  'feature.screenshot.auto_ocr': z.boolean(),
  'feature.screenshot.enabled': z.boolean(),
  'feature.selection.action_items': z.array(SelectionActionSchema),
  'feature.selection.action_window_opacity': z.number(),
  'feature.selection.auto_close': z.boolean(),
  'feature.selection.auto_pin': z.boolean(),
  'feature.selection.compact': z.boolean(),
  'feature.selection.enabled': z.boolean(),
  'feature.selection.filter_list': z.array(text),
  'feature.selection.filter_mode': z.enum(SelectionFilterMode),
  'feature.selection.follow_toolbar': z.boolean(),
  'feature.selection.remember_win_size': z.boolean(),
  'feature.selection.trigger_mode': z.enum(SelectionTriggerMode),
  'feature.translate.action.alter_lang': TranslateLangCodeSchema,
  'feature.translate.action.preferred_lang': TranslateLangCodeSchema,
  'feature.translate.auto_detection_method': z.enum(['franc', 'llm', 'auto']),
  'feature.translate.enable_temperature': z.boolean(),
  'feature.translate.enable_top_p': z.boolean(),
  'feature.translate.mini_window.target_lang': TranslateLangCodeSchema,
  'feature.translate.model_id': text.nullable(),
  'feature.translate.model_prompt': text,
  'feature.translate.page.auto_copy': z.boolean(),
  'feature.translate.page.bidirectional_enabled': z.boolean(),
  'feature.translate.page.bidirectional_pair': z.tuple([TranslateLangCodeSchema, TranslateLangCodeSchema]),
  'feature.translate.page.enable_markdown': z.boolean(),
  'feature.translate.page.scroll_sync': z.boolean(),
  'feature.translate.page.source_language': z.union([TranslateLangCodeSchema, z.literal('auto')]),
  'feature.translate.page.target_language': TranslateLangCodeSchema,
  'feature.translate.reasoning_effort': ReasoningEffortOptionSchema,
  'feature.translate.temperature': z.number(),
  'feature.translate.top_p': z.number(),
  'feature.voice.dictation.hold_shortcut': text,
  'feature.voice.dictation.mouse_hold_enabled': z.boolean(),
  'feature.voice.dictation.toggle_shortcut': text,
  'feature.voice.recognition.language': text,
  'feature.voice.recognition.model_id': text,
  'feature.voice.speech.language': text,
  'feature.voice.speech.model_id': text,
  'feature.voice.speech.speed': z.number(),
  'feature.voice.speech.voice_id': text,
  'image.retry.max_attempts': z.number(),
  'menu.presentation_mode': z.enum(['native', 'cherry']),
  'shortcut.agent.workbench.new_tab': shortcutSchema,
  'shortcut.agent.workbench.open_browser': shortcutSchema,
  'shortcut.agent.workbench.open_changes': shortcutSchema,
  'shortcut.agent.workbench.open_files': shortcutSchema,
  'shortcut.agent.workbench.open_terminal': shortcutSchema,
  'shortcut.agent.workbench.open_trace': shortcutSchema,
  'shortcut.agent.workbench.toggle_bottom': shortcutSchema,
  'shortcut.agent.workspace.open': shortcutSchema,
  'shortcut.app.fullscreen.exit': shortcutSchema,
  'shortcut.app.print': shortcutSchema,
  'shortcut.app.search': shortcutSchema,
  'shortcut.app.settings.open': shortcutSchema,
  'shortcut.app.sidebar.open_1': shortcutSchema,
  'shortcut.app.sidebar.open_2': shortcutSchema,
  'shortcut.app.sidebar.open_3': shortcutSchema,
  'shortcut.app.sidebar.open_4': shortcutSchema,
  'shortcut.app.sidebar.open_5': shortcutSchema,
  'shortcut.app.sidebar.open_6': shortcutSchema,
  'shortcut.app.sidebar.open_7': shortcutSchema,
  'shortcut.app.sidebar.open_8': shortcutSchema,
  'shortcut.app.sidebar.open_9': shortcutSchema,
  'shortcut.app.sidebar.toggle': shortcutSchema,
  'shortcut.app.window.close': shortcutSchema,
  'shortcut.app.window.show': shortcutSchema,
  'shortcut.app.zoom.in': shortcutSchema,
  'shortcut.app.zoom.out': shortcutSchema,
  'shortcut.app.zoom.reset': shortcutSchema,
  'shortcut.assistant.next': shortcutSchema,
  'shortcut.assistant.prev': shortcutSchema,
  'shortcut.chat.context.toggle_new': shortcutSchema,
  'shortcut.chat.input.focus': shortcutSchema,
  'shortcut.chat.message.copy_last': shortcutSchema,
  'shortcut.chat.message.edit_last_user': shortcutSchema,
  'shortcut.chat.message.quote_selection': shortcutSchema,
  'shortcut.chat.message.search': shortcutSchema,
  'shortcut.chat.model.select': shortcutSchema,
  'shortcut.quick_assistant.toggle': shortcutSchema,
  'shortcut.resource.delete_permanently': shortcutSchema,
  'shortcut.screenshot.capture': shortcutSchema,
  'shortcut.selection.capture_text': shortcutSchema,
  'shortcut.selection.toggle': shortcutSchema,
  'shortcut.tab.close': shortcutSchema,
  'shortcut.tab.next': shortcutSchema,
  'shortcut.tab.open_1': shortcutSchema,
  'shortcut.tab.open_2': shortcutSchema,
  'shortcut.tab.open_3': shortcutSchema,
  'shortcut.tab.open_4': shortcutSchema,
  'shortcut.tab.open_5': shortcutSchema,
  'shortcut.tab.open_6': shortcutSchema,
  'shortcut.tab.open_7': shortcutSchema,
  'shortcut.tab.open_8': shortcutSchema,
  'shortcut.tab.open_9': shortcutSchema,
  'shortcut.tab.prev': shortcutSchema,
  'shortcut.topic.clear_messages': shortcutSchema,
  'shortcut.topic.create': shortcutSchema,
  'shortcut.topic.next': shortcutSchema,
  'shortcut.topic.prev': shortcutSchema,
  'shortcut.topic.rename': shortcutSchema,
  'shortcut.topic.sidebar.toggle': shortcutSchema,
  'topic.naming.enabled': z.boolean(),
  'topic.naming_prompt': text,
  'topic.tab.display_mode': z.enum(['time', 'assistant']),
  'topic.tab.position': z.enum(['left', 'right']),
  'topic.tab.show': z.boolean(),
  'ui.custom_css': text,
  'ui.launchpad.app_order': z.array(z.enum(SIDEBAR_FAVORITES)),
  'ui.marketplace.skill_sources': z.array(
    z.object({ id: text, url: text, name: text, kind: z.enum(['github', 'rss', 'json']), createdAt: z.number() })
  ),
  'ui.navbar.position': z.enum(['left', 'top']),
  'ui.tabs.connected': z.boolean(),
  'ui.theme_mode': z.enum(ThemeMode),
  'ui.theme_user.code_font_family': text,
  'ui.theme_user.color_primary': text,
  'ui.theme_user.font_family': text,
  'ui.window_style': z.enum(['transparent', 'opaque'])
} satisfies Partial<{ [K in PreferenceKey]: z.ZodType<PortablePreferenceValue<K>> }>)
type ConfigurationPreferenceKey = keyof typeof CONFIGURATION_PREFERENCE_VALUE_SCHEMAS
export const CONFIGURATION_PREFERENCE_KEYS = Object.freeze(
  Object.keys(CONFIGURATION_PREFERENCE_VALUE_SCHEMAS) as ConfigurationPreferenceKey[]
)

const agentConfigurationSchema = AgentConfigurationSchema.pick({
  avatar: true,
  permission_mode: true,
  reasoning_effort: true,
  service_tier: true,
  env_vars: true,
  language: true
}).strict()
const agentConfigurationKeys = Object.freeze(Object.keys(agentConfigurationSchema.shape))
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
  for (const { key, value } of tables.preference) {
    if (!CONFIGURATION_PREFERENCE_VALUE_SCHEMAS[key as ConfigurationPreferenceKey].safeParse(value).success)
      invalid('Invalid preference value')
  }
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

const cliKey = 'feature.code_cli.configs'
const portableCliFields = Object.keys(portableCodeCliToolStateSchema.shape)

function sanitizeCodeCliConfigs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw
  return Object.fromEntries(
    Object.entries(raw).map(([toolId, state]) => {
      if (!isPlainObject(state)) return [toolId, state]
      const portable = project(state, portableCliFields)
      if (isPlainObject(state.providers)) {
        portable.providers = Object.fromEntries(
          Object.entries(state.providers).map(([id, provider]) => [
            id,
            isPlainObject(provider) && provider.modelId === '' ? { ...provider, modelId: null } : provider
          ])
        )
      }
      return [toolId, portable]
    })
  )
}

// The terminal dialog still reads per-tool directories until the local workspace is initialized.
function mergeCodeCliConfigs(existing: unknown, imported: z.infer<typeof portableCodeCliConfigsSchema>) {
  const merged = new Map(Object.entries(imported).map(([id, state]) => [id, { ...state }]))
  if (isPlainObject(existing)) {
    for (const [id, state] of Object.entries(existing)) {
      if (!isPlainObject(state)) continue
      const { directory, directoryHistory } = state
      const fallback = {
        ...(typeof directory === 'string' && { directory }),
        ...(Array.isArray(directoryHistory) &&
          directoryHistory.every((path) => typeof path === 'string') && { directoryHistory })
      }
      if (Object.keys(fallback).length)
        merged.set(id, { ...(merged.get(id) ?? { providers: {}, current: null }), ...fallback })
    }
  }
  return Object.fromEntries(merged)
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
  if (preferences.has(cliKey)) preferences.set(cliKey, sanitizeCodeCliConfigs(preferences.get(cliKey)))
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
  const existingCli = tx
    .select({ value: preferenceTable.value })
    .from(preferenceTable)
    .where(and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, cliKey)))
    .get()
  for (const row of tables.preference) {
    const value =
      row.key === cliKey
        ? mergeCodeCliConfigs(existingCli?.value, row.value as z.infer<typeof portableCodeCliConfigsSchema>)
        : row.value
    tx.insert(preferenceTable)
      .values({ ...row, value })
      .onConflictDoUpdate({
        target: [preferenceTable.scope, preferenceTable.key],
        set: { value, updatedAt: Date.now() }
      })
      .run()
  }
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
