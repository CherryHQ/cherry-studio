import * as z from 'zod'

import type { PreferenceDefaultScopeType } from '@shared/data/preference/preferenceTypes'
import { AgentLanguageSchema } from '@shared/data/types/agentLanguage'
import {
  MAX_COMPRESS_THRESHOLD_PERCENT,
  MIN_COMPRESS_THRESHOLD_PERCENT,
  MIN_TRUNCATE_THRESHOLD
} from '@shared/data/types/contextSettings'
import { ConversationListSortSchema } from '@shared/data/types/conversationList'
import { ReasoningEffortOptionSchema } from '@shared/types/aiSdk'
import { spellCheckLanguageOptions } from '@shared/utils/languages'

function choice<K extends keyof PreferenceDefaultScopeType, S extends z.ZodType<PreferenceDefaultScopeType[K]>>(
  key: K,
  value: S
) {
  return z.object({ key: z.literal(key), value })
}

const icon = z.enum(['model', 'emoji', 'none'])
const spellCheckLanguages = z
  .array(z.enum(spellCheckLanguageOptions.map(({ value }) => value)))
  .max(spellCheckLanguageOptions.length)
  .refine((codes) => codes.length === new Set(codes).size)
const shortTemplate = z.string().refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 16 * 1024)

export const preferenceChoiceSchemas = [
  choice(
    'app.user.name',
    z
      .string()
      .max(30)
      .regex(/^[^\r\n]*$/)
  ),
  choice('app.spell_check.languages', spellCheckLanguages),
  choice('agent.icon_type', icon),
  choice('agent.language', AgentLanguageSchema.nullable()),
  choice('agent.session.display_mode', z.enum(['time', 'agent', 'workdir', 'status'])),
  choice('agent.session.sort', ConversationListSortSchema),
  choice('assistant.icon_type', icon),
  choice('assistant.tab.sort_type', z.enum(['tags', 'list'])),
  choice(
    'chat.context_settings.compress.threshold_percent',
    z.number().int().min(MIN_COMPRESS_THRESHOLD_PERCENT).max(MAX_COMPRESS_THRESHOLD_PERCENT)
  ),
  choice('chat.context_settings.max_messages', z.number().int().positive().nullable()),
  choice('chat.context_settings.truncate_threshold', z.number().int().min(MIN_TRUNCATE_THRESHOLD)),
  choice('chat.input.context_usage_format', z.enum(['compact', 'exact'])),
  choice('chat.message.font', z.enum(['system', 'serif'])),
  choice('chat.message.font_size', z.number().int().min(12).max(22)),
  choice('chat.message.multi_model.fold_display_mode', z.enum(['expanded', 'compact'])),
  choice('chat.message.multi_model.grid_popover_trigger', z.enum(['hover', 'click'])),
  choice('chat.message.multi_model.style', z.enum(['horizontal', 'vertical', 'fold', 'grid'])),
  choice('chat.message.navigation_mode', z.enum(['none', 'buttons', 'anchor'])),
  choice('chat.message.style', z.enum(['plain', 'bubble'])),
  choice('chat.topics.sort', ConversationListSortSchema),
  choice('data.export.markdown.show_model_provider', z.boolean()),
  choice('feature.agent.file_pane.tab_size', z.literal([2, 4, 8])),
  choice('feature.agent.file_pane.tree_position', z.enum(['left', 'right'])),
  choice('feature.agent.terminal.cursor_style', z.enum(['block', 'bar', 'underline'])),
  choice('feature.notes.default_edit_mode', z.enum(['preview', 'source'])),
  choice('feature.notes.default_view_mode', z.enum(['edit', 'read'])),
  choice('feature.notes.font_family', z.enum(['default', 'serif'])),
  choice('feature.notes.font_size', z.number().int().min(10).max(30)),
  choice(
    'feature.notes.sort_type',
    z.enum(['sort_a2z', 'sort_z2a', 'sort_updated_desc', 'sort_updated_asc', 'sort_created_desc', 'sort_created_asc'])
  ),
  choice('feature.translate.model_prompt', shortTemplate),
  choice('feature.translate.reasoning_effort', ReasoningEffortOptionSchema),
  choice('feature.translate.temperature', z.number().min(0).max(2)),
  choice('feature.translate.top_p', z.number().min(0).max(1)),
  choice('feature.voice.speech.speed', z.number().min(0.5).max(2)),
  choice('topic.naming_prompt', shortTemplate),
  choice('topic.tab.display_mode', z.enum(['time', 'assistant'])),
  choice('topic.tab.position', z.enum(['left', 'right'])),
  choice('ui.theme_user.color_primary', z.string().regex(/^#[a-f\d]{6}$/i))
] as const
