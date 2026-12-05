import { normalizeAgentLanguageInput } from '@shared/ai/agentForm'
import type { AgentLanguageMode } from '@shared/ai/agentForm'
import type { UpdateAssistantDto } from '@shared/data/api/schemas/assistants'
import type { Assistant, AssistantReplyLanguage, AssistantSettings } from '@shared/data/types/assistant'
import { AssistantSettingsSchema, DEFAULT_ASSISTANT_SETTINGS, McpModeSchema } from '@shared/data/types/assistant'
import { DEFAULT_CONTEXT_SETTINGS } from '@shared/data/types/contextSettings'

// ---------------------------------------------------------------------------
// Form state
// ---------------------------------------------------------------------------

type CustomParameter = AssistantSettings['customParameters'][number]

// Fallbacks applied only when the backend row doesn't have a value — mirrors
// original AssistantModelSettings defaults. `enable*` is false by default
// (matches DEFAULT_ASSISTANT_SETTINGS): the sampling parameter is NOT sent to
// the LLM unless the user explicitly opts in.
const UI_DEFAULT_TEMPERATURE = 1.0
const UI_DEFAULT_TOP_P = 1
const UI_DEFAULT_MAX_TOKENS = 4096

/**
 * Flat form state for the Assistant edit dialog. Every editable field lives
 * here so the dialog commits in a single PATCH.
 *
 * `groupId` stores the canonical assistant group reference. Names are resolved
 * only for display by the selector.
 */
export interface AssistantFormState {
  // columns
  name: string
  emoji: string
  description: string
  modelId: Assistant['modelId'] | undefined
  prompt: string
  // settings (flattened from assistant.settings)
  temperature: number
  /** When false, temperature is omitted from the LLM request (model default). */
  enableTemperature: boolean
  topP: number
  enableTopP: boolean
  maxTokens: number
  enableMaxTokens: boolean
  streamOutput: boolean
  maxToolCalls: number
  enableMaxToolCalls: boolean
  /** Task pre-flight confirm: ask before auto-running web / MCP / subtask tools. */
  enableTaskConfirm: boolean
  /** Per-task total-token budget. 0 = unlimited. */
  taskTokenBudget: number
  enableTaskTokenBudget: boolean
  customParameters: CustomParameter[]
  enableBrowser: boolean
  mcpMode: AssistantSettings['mcpMode']
  /** `settings.replyLanguage` in the Agent form's shape, so both share the reply language select. */
  languageMode: AgentLanguageMode
  /** Draft label; only meaningful when `languageMode` is custom. */
  languageCustom: string
  // context management (P2-D assistant override). `contextOverrideEnabled` is
  // the master switch for the OFFLOAD + COMPRESSION fields only.
  contextOverrideEnabled: boolean
  contextCompressEnabled: boolean
  contextTruncateThreshold: number
  /**
   * Serve only the last N messages; null = unlimited. Independent of
   * `contextOverrideEnabled` — it decides how much history a request carries,
   * not what happens when the context overflows, and it persists on its own.
   */
  contextMaxMessages: number | null
  /**
   * Compact once the prompt passes this percent of the available input context.
   * null = inherit the global trigger — same three-state contract as
   * `contextMaxMessages`, so editing a sibling field never freezes an
   * inherited threshold at whatever the global happened to be.
   */
  contextCompressThresholdPercent: number | null
  /** null = no explicit pick (follow the global / current model). */
  contextCompressModelId: string | null
  // relations
  groupId: string | null
  knowledgeBaseIds: string[]
  mcpServerIds: string[]
}

export function initialAssistantFormState(assistant: Assistant): AssistantFormState {
  const settings = assistant.settings ?? ({} as AssistantSettings)
  const mcpMode = McpModeSchema.safeParse(settings.mcpMode)
  const maxTokens = AssistantSettingsSchema.shape.maxTokens.safeParse(settings.maxTokens)
  const ctx = settings.contextSettings
  return {
    name: assistant.name,
    emoji: assistant.emoji,
    description: assistant.description,
    modelId: assistant.modelId,
    prompt: assistant.prompt ?? '',
    temperature: settings.temperature ?? UI_DEFAULT_TEMPERATURE,
    enableTemperature: settings.enableTemperature ?? false,
    topP: settings.topP ?? UI_DEFAULT_TOP_P,
    enableTopP: settings.enableTopP ?? false,
    maxTokens: maxTokens.success ? maxTokens.data : UI_DEFAULT_MAX_TOKENS,
    enableMaxTokens: settings.enableMaxTokens ?? false,
    streamOutput: settings.streamOutput ?? true,
    maxToolCalls: settings.maxToolCalls ?? DEFAULT_ASSISTANT_SETTINGS.maxToolCalls,
    enableMaxToolCalls: settings.enableMaxToolCalls ?? true,
    enableTaskConfirm: settings.enableTaskConfirm ?? true,
    taskTokenBudget: settings.taskTokenBudget ?? 0,
    enableTaskTokenBudget: settings.enableTaskTokenBudget ?? false,
    customParameters: settings.customParameters ?? [],
    enableBrowser: settings.enableBrowser ?? true,
    mcpMode: mcpMode.success ? mcpMode.data : DEFAULT_ASSISTANT_SETTINGS.mcpMode,
    languageMode: settings.replyLanguage?.mode ?? 'off',
    languageCustom: settings.replyLanguage?.mode === 'custom' ? settings.replyLanguage.language : '',
    // Only an offload/compression field means "override": a lone maxMessages is
    // the scope control saved on its own.
    contextOverrideEnabled: ctx != null && (ctx.truncateThreshold !== undefined || ctx.compress !== undefined),
    contextCompressEnabled: ctx?.compress?.enabled ?? DEFAULT_CONTEXT_SETTINGS.compress.enabled,
    contextTruncateThreshold: ctx?.truncateThreshold ?? DEFAULT_CONTEXT_SETTINGS.truncateThreshold,
    contextMaxMessages: ctx?.maxMessages ?? null,
    contextCompressThresholdPercent: ctx?.compress?.thresholdPercent ?? null,
    contextCompressModelId: ctx?.compress?.modelId ?? null,
    groupId: assistant.groupId,
    knowledgeBaseIds: assistant.knowledgeBaseIds ?? [],
    mcpServerIds: assistant.mcpServerIds ?? []
  }
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

/**
 * Result of `diffAssistantUpdate`.
 *
 * `dto` is the complete PATCH body, including `groupId` when the assignment
 * changes.
 */
export interface AssistantDiffResult {
  dto: UpdateAssistantDto
}

export type AssistantSaveIntent = {
  kind: 'update'
  payload: UpdateAssistantDto
}

/**
 * Compute the minimal Assistant PATCH payload.
 *
 * - Columns and settings carry only the keys that changed. The service merges
 *   a partial `settings` object onto the stored value, so untouched historical
 *   settings are neither revalidated nor overwritten.
 * - Relation arrays (knowledgeBaseIds / mcpServerIds) ship only when
 *   their set differs — order-insensitive, matches junction semantics.
 * - Group: placed directly on the DTO as the canonical `groupId`.
 *
 * Returns `null` when nothing changed.
 */
export function diffAssistantUpdate(
  form: AssistantFormState,
  baseline: AssistantFormState,
  assistant: Assistant
): AssistantDiffResult | null {
  const customParametersChanged = JSON.stringify(baseline.customParameters) !== JSON.stringify(form.customParameters)
  const maxTokensChanged = baseline.maxTokens !== form.maxTokens
  const enableMaxTokensChanged = baseline.enableMaxTokens !== form.enableMaxTokens
  const contextSettingsChanged =
    baseline.contextOverrideEnabled !== form.contextOverrideEnabled ||
    // Always compared: the scope control persists whether or not the
    // offload/compression override is on.
    baseline.contextMaxMessages !== form.contextMaxMessages ||
    // Sub-fields only matter while the override is on, so an ON→OFF→ON round
    // trip that lands back on the baseline values fires no spurious PATCH.
    (form.contextOverrideEnabled &&
      (baseline.contextCompressEnabled !== form.contextCompressEnabled ||
        baseline.contextTruncateThreshold !== form.contextTruncateThreshold ||
        baseline.contextCompressThresholdPercent !== form.contextCompressThresholdPercent ||
        baseline.contextCompressModelId !== form.contextCompressModelId))

  const replyLanguage = diffReplyLanguage(baseline, form)

  const settings: NonNullable<UpdateAssistantDto['settings']> = {
    ...(baseline.temperature !== form.temperature ? { temperature: form.temperature } : {}),
    ...(baseline.enableTemperature !== form.enableTemperature ? { enableTemperature: form.enableTemperature } : {}),
    ...(baseline.topP !== form.topP ? { topP: form.topP } : {}),
    ...(baseline.enableTopP !== form.enableTopP ? { enableTopP: form.enableTopP } : {}),
    ...(maxTokensChanged || (enableMaxTokensChanged && form.enableMaxTokens) ? { maxTokens: form.maxTokens } : {}),
    ...(enableMaxTokensChanged ? { enableMaxTokens: form.enableMaxTokens } : {}),
    ...(baseline.streamOutput !== form.streamOutput ? { streamOutput: form.streamOutput } : {}),
    ...(baseline.maxToolCalls !== form.maxToolCalls ? { maxToolCalls: form.maxToolCalls } : {}),
    ...(baseline.enableMaxToolCalls !== form.enableMaxToolCalls ? { enableMaxToolCalls: form.enableMaxToolCalls } : {}),
    ...(baseline.enableTaskConfirm !== form.enableTaskConfirm ? { enableTaskConfirm: form.enableTaskConfirm } : {}),
    ...(baseline.taskTokenBudget !== form.taskTokenBudget ? { taskTokenBudget: form.taskTokenBudget } : {}),
    ...(baseline.enableTaskTokenBudget !== form.enableTaskTokenBudget
      ? { enableTaskTokenBudget: form.enableTaskTokenBudget }
      : {}),
    ...(baseline.enableBrowser !== form.enableBrowser ? { enableBrowser: form.enableBrowser } : {}),
    ...(baseline.mcpMode !== form.mcpMode ? { mcpMode: form.mcpMode } : {}),
    ...(replyLanguage ? { replyLanguage } : {}),
    ...(customParametersChanged ? { customParameters: form.customParameters } : {}),
    ...(contextSettingsChanged
      ? {
          // null clears the override; the `enabled` kill-switch stays global.
          // An empty limit is ABSENT, matching the "follow global" placeholder.
          contextSettings: form.contextOverrideEnabled
            ? {
                truncateThreshold: form.contextTruncateThreshold,
                ...(form.contextMaxMessages !== null ? { maxMessages: form.contextMaxMessages } : {}),
                compress: {
                  enabled: form.contextCompressEnabled,
                  modelId: form.contextCompressModelId,
                  // Absent = inherit the global trigger; the UI's empty field.
                  ...(form.contextCompressThresholdPercent !== null
                    ? { thresholdPercent: form.contextCompressThresholdPercent }
                    : {})
                }
              }
            : form.contextMaxMessages !== null
              ? { maxMessages: form.contextMaxMessages }
              : null
        }
      : {})
  }

  const nameChanged = baseline.name !== form.name
  const emojiChanged = baseline.emoji !== form.emoji
  const descriptionChanged = baseline.description !== form.description
  const modelIdChanged = baseline.modelId !== form.modelId
  const promptChanged = baseline.prompt !== form.prompt
  const settingsChanged = Object.keys(settings).length > 0

  const groupChanged = baseline.groupId !== form.groupId
  const knowledgeBaseIdsChanged = !sameIdSet(baseline.knowledgeBaseIds, form.knowledgeBaseIds)
  const mcpServerIdsChanged = !sameIdSet(baseline.mcpServerIds, form.mcpServerIds)

  if (
    !nameChanged &&
    !emojiChanged &&
    !descriptionChanged &&
    !modelIdChanged &&
    !promptChanged &&
    !settingsChanged &&
    !groupChanged &&
    !knowledgeBaseIdsChanged &&
    !mcpServerIdsChanged
  ) {
    return null
  }

  const dto: UpdateAssistantDto = {
    ...(nameChanged ? { name: form.name.trim() || assistant.name } : {}),
    ...(emojiChanged ? { emoji: form.emoji } : {}),
    ...(descriptionChanged ? { description: form.description } : {}),
    ...(modelIdChanged ? { modelId: form.modelId } : {}),
    ...(promptChanged ? { prompt: form.prompt } : {}),
    ...(settingsChanged ? { settings } : {}),
    ...(knowledgeBaseIdsChanged ? { knowledgeBaseIds: form.knowledgeBaseIds } : {}),
    ...(mcpServerIdsChanged ? { mcpServerIds: form.mcpServerIds } : {}),
    ...(groupChanged ? { groupId: form.groupId } : {})
  }

  return { dto }
}

export function diffAssistantSaveIntent(
  form: AssistantFormState,
  baseline: AssistantFormState,
  assistant: Assistant
): AssistantSaveIntent | null {
  const diff = diffAssistantUpdate(form, baseline, assistant)
  if (!diff) return null

  return {
    kind: 'update',
    payload: diff.dto
  }
}

/** The reply language to save, or `undefined` when it is unchanged or an "Other language" draft is not valid yet. */
function diffReplyLanguage(baseline: AssistantFormState, form: AssistantFormState): AssistantReplyLanguage | undefined {
  if (form.languageMode !== 'custom') {
    return baseline.languageMode === form.languageMode ? undefined : { mode: form.languageMode }
  }
  const language = normalizeAgentLanguageInput(form.languageCustom)
  if (language === null) return undefined
  if (baseline.languageMode === 'custom' && normalizeAgentLanguageInput(baseline.languageCustom) === language) {
    return undefined
  }
  return { mode: 'custom', language }
}

/** Order-insensitive id-set equality; junction tables don't carry ordering. */
function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((id) => set.has(id))
}
