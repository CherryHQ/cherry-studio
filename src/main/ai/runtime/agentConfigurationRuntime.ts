import type { CompactionSettings } from '@earendil-works/pi-durable'

import type { AgentConfiguration } from '@shared/data/api/schemas/agents'
import type { EffectiveContextSettings } from '@shared/data/types/contextSettings'
import type { ReasoningSummary } from '@shared/data/types/model'
import { resolveEffectiveContextSettings } from '@shared/utils/contextSettings'

/** Per-turn inference parameter overrides derived from `AgentConfiguration`. */
interface AgentInferenceOverrides {
  temperature?: number
  topP?: number
  maxOutputTokens?: number
  reasoningSummary?: ReasoningSummary
}

/** Resolve gated inference overrides (`temperature`, `topP`, `maxOutputTokens`, `reasoningSummary`). */
export function resolveAgentInferenceOverrides(config?: AgentConfiguration): AgentInferenceOverrides {
  if (!config) return {}
  const temperature =
    config.enable_temperature === true && typeof config.temperature === 'number' && Number.isFinite(config.temperature)
      ? config.temperature
      : undefined
  const topP =
    config.enable_top_p === true && typeof config.top_p === 'number' && Number.isFinite(config.top_p)
      ? config.top_p
      : undefined
  const maxOutputTokens =
    config.enable_max_tokens === true &&
    typeof config.max_tokens === 'number' &&
    Number.isInteger(config.max_tokens) &&
    config.max_tokens >= 1
      ? config.max_tokens
      : undefined
  const reasoningSummary = config.reasoning_summary

  return {
    ...(temperature !== undefined && { temperature }),
    ...(topP !== undefined && { topP }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(reasoningSummary !== undefined && { reasoningSummary })
  }
}

/**
 * Resolve Pi-Durable `AgentChange.maxTurns`.
 * Returns `null` when unset/disabled so Pi-Durable clears any previously stored turn limit.
 */
export function resolveAgentMaxTurns(config?: AgentConfiguration): number | null {
  if (
    config?.enable_max_tool_calls === true &&
    typeof config.max_tool_calls === 'number' &&
    Number.isFinite(config.max_tool_calls) &&
    config.max_tool_calls >= 1
  ) {
    return Math.floor(config.max_tool_calls)
  }
  return null
}

/**
 * Resolve Pi-Durable `AgentChange.compaction` for an Agent with explicit `context_settings`.
 * Returns `null` when `config.context_settings` is unset/null so harness defaults apply cleanly.
 */
export function resolveAgentCompactionPolicy(
  config: AgentConfiguration | undefined,
  globals: EffectiveContextSettings,
  contextWindow: number | undefined
): CompactionSettings | null {
  if (config?.context_settings == null) return null
  const effective = resolveEffectiveContextSettings(globals, config.context_settings)
  if (!effective.enabled || !effective.compress.enabled) {
    return { enabled: false }
  }
  if (contextWindow !== undefined && contextWindow > 0) {
    const reserveTokens = Math.max(0, Math.round((contextWindow * (100 - effective.compress.thresholdPercent)) / 100))
    return { enabled: true, reserveTokens }
  }
  return { enabled: true }
}
