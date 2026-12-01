import type { TomlTable } from 'smol-toml'

import type { Serializable } from '@shared/types/serializable'

import {
  codexPermissionModeToConfig,
  isCodexPermissionMode,
  isCodexReasoningEffort,
  isOpenCodePermissionMode
} from './permissionModes'
import type { CliConfigWriteArgs } from './types'
import { asRecord } from './values'

export const CLAUDE_MANAGED_TOP_LEVEL_KEYS = ['attribution', 'effortLevel'] as const

export const CLAUDE_MANAGED_PERMISSION_KEYS = ['defaultMode'] as const

export const CLAUDE_MANAGED_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  // Cherry writes ANTHROPIC_AUTH_TOKEN, never ANTHROPIC_API_KEY — but the key
  // stays managed so a stale/user-set API key gets scrubbed on apply. If both
  // are present Claude Code prefers ANTHROPIC_API_KEY, which would silently
  // shadow the injected token (#15089).
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'ENABLE_TOOL_SEARCH',
  'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'DISABLE_AUTOUPDATER',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_DISABLE_BUNDLED_SKILLS',
  'DISABLE_COMPACT',
  'CLAUDE_CODE_DISABLE_1M_CONTEXT',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'CLAUDE_CODE_DISABLE_TERMINAL_TITLE',
  'DISABLE_EXTRA_USAGE_COMMAND',
  'CLAUDE_CODE_ATTRIBUTION_HEADER'
] as const

export const OPEN_CODE_WRITABLE_TOP_LEVEL_KEYS = ['autoCompact', 'permissionMode'] as const

/** Codex keys Cherry writes for its own model connection, not for the user's account. */
export const CODEX_CHERRY_MODEL_KEYS = ['model_context_window', 'model_auto_compact_token_limit'] as const

export const QWEN_WRITABLE_SETTINGS_KEYS = {
  general: ['vimMode', 'enableAutoUpdate'] as const,
  ui: ['hideBanner'] as const,
  privacy: ['usageStatisticsEnabled'] as const,
  tools: ['approvalMode'] as const,
  permissions: ['autoMode'] as const
} as const

export const QWEN_MANAGED_SETTINGS_KEYS = mergeManagedSettingsKeys(QWEN_WRITABLE_SETTINGS_KEYS, {
  general: ['preferredEditor', 'outputLanguage', 'cleanupPeriodDays'] as const,
  context: ['fileName'] as const
})

export const KIMI_WRITABLE_TOP_LEVEL_KEYS = [
  'default_permission_mode',
  'default_plan_mode',
  'merge_all_available_skills',
  'telemetry'
] as const

export const KIMI_MANAGED_TOP_LEVEL_KEYS = KIMI_WRITABLE_TOP_LEVEL_KEYS

export const KIMI_WRITABLE_SECTION_KEYS = {
  thinking: ['enabled'] as const,
  background: ['keep_alive_on_exit'] as const,
  experimental: ['micro_compaction'] as const
} as const

export const KIMI_MANAGED_SECTION_KEYS = mergeManagedSettingsKeys(KIMI_WRITABLE_SECTION_KEYS, {
  thinking: ['enabled', 'effort'] as const,
  loop_control: ['max_steps_per_turn', 'max_retries_per_step', 'reserved_context_size'] as const,
  background: ['max_running_tasks', 'keep_alive_on_exit'] as const,
  experimental: ['micro_compaction'] as const
})

export type ManagedSettingsKeys = Record<string, readonly string[]>

export function mergeManagedSettingsKeys(...groups: ManagedSettingsKeys[]): ManagedSettingsKeys {
  const merged: Record<string, string[]> = {}

  for (const group of groups) {
    for (const [section, keys] of Object.entries(group)) {
      merged[section] = [...new Set([...(merged[section] ?? []), ...keys])]
    }
  }

  // oxlint-disable-next-line quality/no-known-value-widening -- Section names are runtime keys; publish read-only lists instead of exposing the mutable accumulator.
  return merged
}

export function applyManagedJsonSettings(
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Existing file values can be native TOML or foreign JSON fields; this helper copies and removes keys without parsing them.
  target: Record<string, unknown>,
  source: NonNullable<CliConfigWriteArgs['configBlob']>,
  managedKeys: ManagedSettingsKeys,
  topLevelKeys: readonly string[] = []
): void {
  for (const key of topLevelKeys) {
    delete target[key]

    if (source[key] !== undefined) target[key] = source[key]
  }

  for (const [section, keys] of Object.entries(managedKeys)) {
    const nextSection = { ...asRecord(target[section]) }

    for (const key of keys) delete nextSection[key]

    const sourceSection = asRecord(source[section])

    for (const key of keys) {
      if (sourceSection[key] !== undefined) nextSection[key] = sourceSection[key]
    }

    if (Object.keys(nextSection).length > 0) target[section] = nextSection
    else delete target[section]
  }
}

/** Kimi's TOML config adds managed top-level keys on top of the section merge. */
export function applyManagedTomlSettings(
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Native TOML and raw edited values are preserved here; target-format serialization performs the final validation.
  target: Record<string, unknown>,
  source: NonNullable<CliConfigWriteArgs['configBlob']>
): void {
  applyManagedJsonSettings(target, source, KIMI_MANAGED_SECTION_KEYS, KIMI_MANAGED_TOP_LEVEL_KEYS)
}

/** Kimi's TOML config build path: only clears/restores the WRITABLE subset (unlike clear.ts's full wipe). */
export function applyWritableTomlSettings(
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Native TOML and raw edited values are preserved here; target-format serialization performs the final validation.
  target: Record<string, unknown>,
  source: NonNullable<CliConfigWriteArgs['configBlob']>
): void {
  applyManagedJsonSettings(target, source, KIMI_WRITABLE_SECTION_KEYS, KIMI_WRITABLE_TOP_LEVEL_KEYS)
}

export interface CodexOptionValues {
  disableResponseStorage?: unknown
  goalMode?: unknown
  permissionMode?: unknown
  reasoningEffort?: unknown
}

export interface OpenCodeOptionValues {
  autoCompact?: unknown
  permissionMode?: unknown
}

export function applyCodexOptions(config: TomlTable, options: CodexOptionValues): void {
  if ('disableResponseStorage' in options) {
    if (options.disableResponseStorage === true) config.disable_response_storage = true
    else delete config.disable_response_storage
  }
  if ('goalMode' in options) {
    // SAFETY: Existing features table entries come from parsed TOML and preserve native TOML values.
    const features = { ...(asRecord(config.features) as TomlTable) }
    if (options.goalMode === true) features.goals = true
    else delete features.goals
    if (Object.keys(features).length) config.features = features
    else delete config.features
  }
  if ('permissionMode' in options) {
    delete config.approval_policy
    delete config.sandbox_mode
    if (isCodexPermissionMode(options.permissionMode))
      Object.assign(config, codexPermissionModeToConfig(options.permissionMode))
  }
  if ('reasoningEffort' in options) {
    if (isCodexReasoningEffort(options.reasoningEffort)) config.model_reasoning_effort = options.reasoningEffort
    else delete config.model_reasoning_effort
  }
}

export function applyOpenCodeOptions(config: Record<string, Serializable>, options: OpenCodeOptionValues): void {
  if ('autoCompact' in options) {
    delete config.autoCompact
    // SAFETY: Existing compaction fields come from parsed JSONC and preserve valid JSON values.
    const compaction = { ...(asRecord(config.compaction) as Record<string, Serializable>) }
    if (typeof options.autoCompact === 'boolean') compaction.auto = options.autoCompact
    else delete compaction.auto
    if (Object.keys(compaction).length) config.compaction = compaction
    else delete config.compaction
  }
  if ('permissionMode' in options) {
    if (isOpenCodePermissionMode(options.permissionMode)) config.permission = options.permissionMode
    else delete config.permission
  }
}
