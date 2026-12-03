/**
 * TODO：distinguish static and dynamic system prompt and xml-based user prompt
 */

import type { ToolSet } from 'ai'

import { buildGenUiGuidance, GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { getEffectiveAssistantLanguage } from '@main/ai/utils/agentLanguage'
import { PICTURE_INSTRUCTIONS } from '@main/ai/utils/pictureInstructions'
import { replacePromptVariables } from '@main/utils/prompt'
import type { Assistant } from '@shared/data/types/assistant'
import type { Model } from '@shared/data/types/model'

import { TOOL_EXEC_TOOL_NAME } from '../../../tools/adapters/aiSdk/meta/toolExec'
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
  /** This request can execute web search: adds the picture guidance and a volatile local-date anchor. */
  webSearchEnabled?: boolean
  mcpInstructions?: string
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

  if (tools && TOOL_SEARCH_TOOL_NAME in tools) {
    sections.push(getDeferredToolsSystemPrompt(deferredEntries, tools ? TOOL_EXEC_TOOL_NAME in tools : false))
  } else if (tools && TOOL_EXEC_TOOL_NAME in tools) {
    // Code Mode without deferred tools (tiny pool, opt-in): still teach the
    // single-cell chaining contract so the model uses `tool_exec`.
    sections.push(getDeferredToolsSystemPrompt(deferredEntries, true))
  }

  // No persisted-output section here: that protocol is taught in-band — the
  // marker itself carries the retrieval line (getVFSOffloadReminder) and the
  // fs_read tool description carries the paging + coverage contract — so
  // conversations that never truncate pay nothing for it.

  if (hasCitableTools) {
    sections.push(CITATIONS_SYSTEM_PROMPT)
  }

  if (webSearchEnabled) {
    sections.push(PICTURE_INSTRUCTIONS)
  }

  if (tools && GEN_UI_TOOL_NAME in tools) {
    sections.push(buildGenUiGuidance(`\`${GEN_UI_TOOL_NAME}\``))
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

export function buildWebSearchDateContext(now: Date): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `<current-date>${year}-${month}-${day}</current-date>\nInterpret relative dates such as today, this month, and the last 30 days from this date. Do not substitute dates remembered from training or earlier conversation turns.`
}
