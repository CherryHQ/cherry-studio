/**
 * TODO：distinguish static and dynamic system prompt and xml-based user prompt
 */

import type { ToolSet } from 'ai'

import { getEffectiveAssistantLanguage } from '@main/ai/utils/agentLanguage'
import { t } from '@main/i18n'
import { replacePromptVariables } from '@main/utils/prompt'
import type { Assistant } from '@shared/data/types/assistant'
import type { Model } from '@shared/data/types/model'

import { SKILL_FILE_PREVIEW_MAX_SIZE_BYTES, skillService } from '../../../skills/SkillService'
import { TOOL_SEARCH_TOOL_NAME } from '../../../tools/adapters/aiSdk/meta/toolSearch'
import type { ToolEntry } from '../../../tools/adapters/aiSdk/types'
import { CITATIONS_SYSTEM_PROMPT } from '../prompts/citations'
import { getDeferredToolsSystemPrompt } from '../prompts/deferredTools'

export interface AssembleSystemPromptInput {
  assistant?: Assistant
  model: Model
  /** Final tool set going to the model — checked for `tool_search` membership. */
  tools?: ToolSet
  /** Entries hidden behind `tool_search`. Used to build the namespace inventory. */
  deferredEntries?: readonly ToolEntry[]
  /** True only when a selected first-party lookup tool with the citation-id contract remains available. */
  hasCitableTools?: boolean
  /** Add a volatile local-date anchor when this request can execute web search. */
  webSearchEnabled?: boolean
  mcpInstructions?: string
  /** Skills attached to the user turn, by mirror folder name. Each SKILL.md is inlined as instructions. */
  skillFolderNames?: readonly string[]
  /** Injectable clock for deterministic tests. */
  now?: Date
}

export async function assembleSystemPrompt(input: AssembleSystemPromptInput): Promise<string | undefined> {
  const { assistant, model, tools, deferredEntries, hasCitableTools = false, webSearchEnabled = false } = input

  const sections: string[] = []

  // `anthropic-cache` checks the original assistant prompt for volatile time variables before caching.
  if (assistant?.prompt) {
    const resolved = await replacePromptVariables(assistant.prompt, model.name)
    if (resolved) sections.push(resolved)
  }

  if (input.skillFolderNames?.length) {
    sections.push(await buildSkillInstructionsSection(input.skillFolderNames))
  }

  if (tools && TOOL_SEARCH_TOOL_NAME in tools) {
    sections.push(getDeferredToolsSystemPrompt(deferredEntries))
  }

  // No persisted-output section here: that protocol is taught in-band — the
  // marker itself carries the retrieval line (getVFSOffloadReminder) and the
  // fs_read tool description carries the paging + coverage contract — so
  // conversations that never truncate pay nothing for it.

  if (hasCitableTools) {
    sections.push(CITATIONS_SYSTEM_PROMPT)
  }

  if (webSearchEnabled) {
    sections.push(buildWebSearchDateContext(input.now ?? new Date()))
  }

  if (input.mcpInstructions) sections.push(input.mcpInstructions)

  // Last, so a language named in the Assistant's own prompt above still wins.
  const replyLanguage = assistant ? getEffectiveAssistantLanguage(assistant) : null
  if (replyLanguage) {
    sections.push(
      `By default, respond in ${replyLanguage}. If the instructions above specify a different language, follow that instruction instead.`
    )
  }

  if (sections.length === 0) return undefined
  return sections.join('\n\n')
}

/**
 * Inline the SKILL.md of every attached skill as a system-prompt instruction block. Chat topics
 * have no runtime that loads skills by name (unlike agent topics), so the descriptor text itself
 * must travel with the request (#19773). A missing, disabled, or oversized SKILL.md fails the
 * turn instead of silently dropping the instructions — the localized error reaches the UI
 * through the stream's pre-start error funnel.
 */
async function buildSkillInstructionsSection(folderNames: readonly string[]): Promise<string> {
  const blocks: string[] = []
  const limitMb = SKILL_FILE_PREVIEW_MAX_SIZE_BYTES / (1024 * 1024)
  let totalBytes = 0
  for (const folderName of folderNames) {
    const state = await skillService.readSkillMdByFolderName(folderName)
    // Literal keys per branch: the i18n static check only resolves literal translation calls.
    if (state.status === 'missing') {
      throw new Error(t('skill.attach.missing', { name: folderName, limit: limitMb }))
    }
    if (state.status === 'error') {
      if (state.reason === 'disabled') {
        throw new Error(t('skill.attach.disabled', { name: folderName, limit: limitMb }))
      }
      if (state.reason === 'too-large') {
        throw new Error(t('skill.attach.too_large', { name: folderName, limit: limitMb }))
      }
      throw new Error(t('skill.attach.unreadable', { name: folderName, limit: limitMb }))
    }
    // Each descriptor alone fits the limit; the combined section must fit it too.
    totalBytes += Buffer.byteLength(state.content)
    if (totalBytes > SKILL_FILE_PREVIEW_MAX_SIZE_BYTES) {
      throw new Error(t('skill.attach.total_too_large', { limit: limitMb }))
    }
    blocks.push(`<skill name="${escapeXmlAttribute(folderName)}">\n${state.content.trim()}\n</skill>`)
  }
  return `<attached-skills>\nThe user attached the following skills to this conversation. Follow the instructions inside each block.\n${blocks.join('\n')}\n</attached-skills>`
}

/** Folder names may contain characters meaningful to the pseudo-XML wrapper — escape them. */
function escapeXmlAttribute(value: string): string {
  return value.replace(/[<>&"']/g, (ch) => `&#${ch.charCodeAt(0)};`)
}

export function buildWebSearchDateContext(now: Date): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `<current-date>${year}-${month}-${day}</current-date>\nInterpret relative dates such as today, this month, and the last 30 days from this date. Do not substitute dates remembered from training or earlier conversation turns.`
}
