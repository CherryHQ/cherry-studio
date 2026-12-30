import type { ToolSet } from 'ai'

import { loggerService } from '@logger'
import { chatErrorContext } from '@main/ai/utils/chatErrorContext'
import { redactToShape } from '@main/ai/utils/redactToShape'

import { getTrustedLocalToolTerminalFailure, recordTrustedLocalToolTerminalFailure } from './localToolTerminalOutcome'
import type { AgentLoopHooks, ToolExecutionStartEvent } from './types'

export const logger = loggerService.withContext('agentLoop')

function requestIdOf(context: unknown): string | undefined {
  if (typeof context !== 'object' || context === null) return undefined
  const requestId = (context as { requestId?: unknown }).requestId
  return typeof requestId === 'string' ? requestId : undefined
}

/** Swallows throws with a warn log. Returns `undefined` if missing or threw. */
export async function safeCall<F extends (...args: never[]) => unknown>(
  name: string,
  cb: F | undefined,
  ...args: Parameters<F>
): Promise<Awaited<ReturnType<F>> | undefined> {
  if (!cb) return undefined
  try {
    return (await cb(...args)) as Awaited<ReturnType<F>>
  } catch (err) {
    logger.warn(`hook ${name} threw`, err as Error)
    return undefined
  }
}

/** Isolates a hook forwarded to AI SDK. `undefined` if no source hook. */
export function wrapForwardedHook<F extends (...args: never[]) => unknown>(
  name: string,
  fn: F | undefined
): F | undefined {
  if (!fn) return undefined
  return ((...args: Parameters<F>) => safeCall(name, fn, ...args)) as F
}

/**
 * Brackets each tool's `execute` with start/end hooks. `durationMs`
 * excludes hook latency, matching v7's `executeToolCall`. Errors
 * propagate after the end hook runs.
 */
export function wrapToolsWithExecutionHooks(tools: ToolSet | undefined, hooks: AgentLoopHooks): ToolSet | undefined {
  if (!tools) return tools

  const wrapped: ToolSet = {}
  for (const [name, tool] of Object.entries(tools)) {
    const originalExecute = tool.execute
    if (typeof originalExecute !== 'function') {
      wrapped[name] = tool
      continue
    }
    wrapped[name] = {
      ...tool,
      execute: async (input: unknown, options) => {
        const startEvent: ToolExecutionStartEvent = {
          callId: options.toolCallId,
          toolName: name,
          input,
          messages: options.messages
        }
        await safeCall('onToolExecutionStart', hooks.onToolExecutionStart, startEvent)

        const startTime = performance.now()
        try {
          // NB: AI SDK v6 allows `execute` to return AsyncIterable for preliminary results.
          // No current tool uses that; the end hook would fire prematurely if one did.
          const output = await originalExecute(input, options)
          // Record trusted terminal failures against this request so an
          // approval-resumed execution (which never becomes a recorded step)
          // can still stop the loop from `prepareStep`. See
          // `localToolTerminalOutcome`.
          const terminalFailure = getTrustedLocalToolTerminalFailure(output)
          if (terminalFailure) {
            recordTrustedLocalToolTerminalFailure(
              requestIdOf(options.experimental_context),
              options.toolCallId,
              terminalFailure
            )
          }
          const durationMs = performance.now() - startTime
          await safeCall('onToolExecutionEnd', hooks.onToolExecutionEnd, {
            ...startEvent,
            durationMs,
            toolOutput: { type: 'tool-result', output }
          })
          return output
        } catch (error) {
          const durationMs = performance.now() - startTime
          // Without this, a failed tool call survives only as the `tool-error` part's text in
          // the chat record — a bundle source that is opt-in and off by default.
          if (!options.abortSignal?.aborted) {
            logger.warn('Tool execution failed', {
              toolName: name,
              toolCallId: options.toolCallId,
              durationMs: Math.round(durationMs),
              inputShape: redactToShape(input),
              err: chatErrorContext(error)
            })
          }
          await safeCall('onToolExecutionEnd', hooks.onToolExecutionEnd, {
            ...startEvent,
            durationMs,
            toolOutput: { type: 'tool-error', error }
          })
          throw error
        }
      }
    } as ToolSet[string]
  }
  return wrapped
}
