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
async function runTurnObserverHook<TInput>(
  hook: HookToken<TInput, void, 'observe'>,
  input: TInput,
  label: string
): Promise<void> {
  const registry = application.getExisting('PluginRegistryService')
  if (!registry) return
  try {
    await registry.observe(hook, input, (pluginId, error) =>
      logger.warn(`Agent ${label} hook from plugin "${pluginId}" failed`, error as Error)
    )
  } catch (error) {
    logger.warn(`Agent ${label} observer dispatch failed`, error as Error)
  }
}

/** Notify plugins when an Agent turn begins in a workspace. */
export async function notifyAgentTurnBefore(input: AgentTurnBeforeInput): Promise<void> {
  await runTurnObserverHook(agentTurnBeforeHook, input, 'turn-before')
}

/** Notify plugins when an Agent turn reaches a terminal `turn` boundary. */
export async function notifyAgentTurnAfter(input: AgentTurnAfterInput): Promise<void> {
  await runTurnObserverHook(agentTurnAfterHook, input, 'turn-after')
}
