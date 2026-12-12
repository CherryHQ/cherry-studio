import { application } from '@application'
import type { HookToken } from '@cherrystudio/plugin-sdk/server'
import {
  type AgentTurnAfterInput,
  agentTurnAfterHook,
  type AgentTurnBeforeInput,
  agentTurnBeforeHook
} from '@cherrystudio/plugin-sdk/server/agent'
import { loggerService } from '@logger'

const logger = loggerService.withContext('AgentPluginTurnHooks')
const MAX_PROMPT_EXCERPT_CHARS = 120

/** Collapse whitespace and truncate user message text parts for turn labels. */
export function extractTurnPromptExcerpt(
  parts?: readonly { readonly type?: string; readonly text?: string }[]
): string | undefined {
  if (!parts?.length) return undefined
  const text = parts
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text!.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return undefined
  return text.length > MAX_PROMPT_EXCERPT_CHARS ? `${text.slice(0, MAX_PROMPT_EXCERPT_CHARS - 1)}…` : text
}

async function runTurnObserverHook<TInput>(
  hook: HookToken<TInput, void, 'observe'>,
  input: TInput,
  label: string
): Promise<void> {
  const registry = application.getExisting('PluginRegistryService')
  if (!registry) return
  const hooks = registry.getHooks?.()
  if (!hooks || typeof hooks.runObserver !== 'function') return

  await hooks.runObserver(
    hook,
    input,
    (pluginId, generation) => registry.makeHookContext(pluginId, generation),
    (pluginId, error) => logger.warn(`Agent ${label} hook from plugin "${pluginId}" failed`, error as Error)
  )
}

/** Notify plugins when an Agent turn begins in a workspace. */
export async function notifyAgentTurnBefore(input: AgentTurnBeforeInput): Promise<void> {
  await runTurnObserverHook(agentTurnBeforeHook, input, 'turn-before')
}

/** Notify plugins when an Agent turn reaches a terminal `turn` boundary. */
export async function notifyAgentTurnAfter(input: AgentTurnAfterInput): Promise<void> {
  await runTurnObserverHook(agentTurnAfterHook, input, 'turn-after')
}
