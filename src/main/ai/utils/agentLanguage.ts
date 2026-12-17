import { application } from '@application'
import { getAppLanguage } from '@main/i18n'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { AgentLanguageSchema } from '@shared/data/types/agentLanguage'
import type { Assistant } from '@shared/data/types/assistant'
import { defaultLanguage, languageEnglishNameMap } from '@shared/utils/languages'

/** Trimmed, non-empty, length-bounded label via the shared schema; null when invalid. */
function normalizeAgentLanguage(value: unknown): string | null {
  const parsed = AgentLanguageSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/**
 * Pure precedence rule between the two language sources:
 *
 * - Per-agent `configuration.language`: non-empty string overrides; `null`
 *   explicitly opts out; anything else inherits the global value.
 * - Global `agent.language` preference: valid label = default; null/invalid = none.
 */
function resolveEffectiveAgentLanguage(
  agent: Pick<AgentEntity, 'configuration'>,
  globalLanguage: string | null | undefined
): string | null {
  const perAgent = agent.configuration?.language

  if (perAgent === null) return null
  return normalizeAgentLanguage(perAgent) ?? normalizeAgentLanguage(globalLanguage)
}

/**
 * Resolve the effective reply language for an agent against the live
 * `agent.language` preference. Unlike the pure rule above, this reads ambient
 * state and does not swallow errors: a failing PreferenceService must surface
 * to the caller constructing the connection/prompt, not silently drop the
 * language constraint.
 *
 * Values are human-readable language labels (e.g. "English", "ไทย"), not app locale codes.
 */
export function getEffectiveAgentLanguage(agent: Pick<AgentEntity, 'configuration'>): string | null {
  return resolveEffectiveAgentLanguage(agent, application.get('PreferenceService').get('agent.language'))
}

/**
 * Resolve an Assistant's `settings.replyLanguage` with the Agent options: `custom` names the language,
 * `inherit` follows the live `agent.language` preference, and `off` or an unset value adds no constraint.
 */
export function getEffectiveAssistantLanguage(assistant: Pick<Assistant, 'settings'>): string | null {
  const replyLanguage = assistant.settings.replyLanguage
  if (!replyLanguage || replyLanguage.mode === 'off') return null
  return normalizeAgentLanguage(
    replyLanguage.mode === 'custom'
      ? replyLanguage.language
      : application.get('PreferenceService').get('agent.language')
  )
}

/**
 * English name of the current UI language (e.g. "Chinese (Simplified)"). Tool-call purpose descriptions follow
 * it because the approval prompt shows them next to localized UI, independent of the Agent reply language.
 */
export function getToolPurposeLanguage(): string {
  return languageEnglishNameMap[getAppLanguage()] ?? languageEnglishNameMap[defaultLanguage]
}
