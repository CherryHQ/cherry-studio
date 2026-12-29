/**
 * TODO：distinguish static and dynamic system prompt and xml-based user prompt
 */

import type { ToolSet } from 'ai'

import { GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { getEffectiveAssistantLanguage } from '@main/ai/utils/agentLanguage'
import { builtinChatGuidance } from '@main/services/plugins/builtinAgentPlugins'
import { replacePromptVariables } from '@main/utils/prompt'
import type { Assistant } from '@shared/data/types/assistant'
import type { Model } from '@shared/data/types/model'

import { TOOL_SEARCH_TOOL_NAME } from '../../../tools/adapters/aiSdk/meta/toolSearch'
import type { ToolEntry } from '../../../tools/adapters/aiSdk/types'
import { getDeferredToolsSystemPrompt } from '../prompts/deferredTools'

export interface AssembleSystemPromptInput {
  assistant?: Assistant
  /** Per-conversation system prompt overriding `assistant.prompt` (including `""` to clear it). */
  systemPromptOverride?: string
  model: Model
  /** Final tool set going to the model — checked for `tool_search` membership. */
  tools?: ToolSet
  /** Entries hidden behind `tool_search`. Used to build the namespace inventory. */
  deferredEntries?: readonly ToolEntry[]
  /** Selected first-party lookups, including deferred entries but excluding client replacements. */
  citableTools?: readonly string[]
  /** This request can execute web search: adds the picture guidance and a volatile local-date anchor. */
  webSearchEnabled?: boolean
  mcpInstructions?: string
  /** Injectable clock for deterministic tests. */
  now?: Date
}

export async function assembleSystemPrompt(input: AssembleSystemPromptInput): Promise<string | undefined> {
  const { assistant, model, tools, deferredEntries, citableTools, webSearchEnabled = false } = input

  const sections: string[] = []

  // `anthropic-cache` checks the effective prompt for volatile time variables before caching.
  const rawPrompt = input.systemPromptOverride !== undefined ? input.systemPromptOverride : assistant?.prompt
  if (rawPrompt) {
    const resolved = await replacePromptVariables(rawPrompt, model.name)
    if (resolved) sections.push(resolved)
  }

  if (tools && TOOL_SEARCH_TOOL_NAME in tools) {
    sections.push(getDeferredToolsSystemPrompt(deferredEntries))
  }

  // No persisted-output section here: that protocol is taught in-band — the
  // marker itself carries the retrieval line (getVFSOffloadReminder) and the
  // fs_read tool description carries the paging + coverage contract — so
  // conversations that never truncate pay nothing for it.

  sections.push(
    ...builtinChatGuidance(
      {
        citableTools,
        webSearchEnabled,
        genUiTool: tools && GEN_UI_TOOL_NAME in tools ? `\`${GEN_UI_TOOL_NAME}\`` : undefined
      },
      input.now
    )
  )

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
