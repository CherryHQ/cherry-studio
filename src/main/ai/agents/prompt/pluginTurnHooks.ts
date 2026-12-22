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

/** Upper bound for waiting on `agent.turn.before` observers before admitting a turn. */
export const AGENT_TURN_BEFORE_TIMEOUT_MS = 3_000

export type AgentTurnBeforeResult = 'completed' | 'timed-out' | 'aborted'

function runTurnObserverHook<TInput>(
  hook: HookToken<TInput, void, 'observe'>,
  input: TInput,
  label: string
): Promise<void> | undefined {
  const registry = application.getExisting('PluginRegistryService')
  return registry
    ?.observe(hook, input, (pluginId, error) =>
      logger.warn(`Agent ${label} hook from plugin "${pluginId}" failed`, error as Error)
    )
    .catch((error: unknown) => logger.warn(`Agent ${label} observer dispatch failed`, error as Error))
}

/**
 * Notify plugins when an Agent turn is about to execute in a workspace.
 * Waits up to `timeoutMs` (or until `signal` aborts) so baseline capture finishes
 * before the first tool edit without indefinitely blocking the Agent turn.
 */
export function notifyAgentTurnBefore(
  input: AgentTurnBeforeInput,
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
): Promise<AgentTurnBeforeResult> | undefined {
  if (options?.signal?.aborted) return Promise.resolve('aborted')

  const timeoutMs = options?.timeoutMs ?? AGENT_TURN_BEFORE_TIMEOUT_MS
  const signal = options?.signal
  const work = runTurnObserverHook(agentTurnBeforeHook, input, 'turn-before')

  if (!work) return
  if (input.timing === 'already-running') return work.then(() => 'completed' as const)

  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  return new Promise<AgentTurnBeforeResult>((resolve) => {
    let settled = false
    const finish = (result: AgentTurnBeforeResult) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      resolve(result)
    }

    timer = setTimeout(() => {
      logger.warn(`Agent turn-before hook timed out after ${timeoutMs}ms. Continuing turn.`)
      finish('timed-out')
    }, timeoutMs)

    if (signal) {
      onAbort = () => finish('aborted')
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    void work.then(() => finish('completed'))
  })
}

/** Notify plugins when an Agent turn reaches a terminal `turn` boundary. */
export async function notifyAgentTurnAfter(input: AgentTurnAfterInput): Promise<void> {
  await runTurnObserverHook(agentTurnAfterHook, input, 'turn-after')
}
