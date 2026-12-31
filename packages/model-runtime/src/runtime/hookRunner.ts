import type { ToolSet } from 'ai'

import { chatErrorContext } from '../errors/chatErrorContext'
import { redactToShape } from '../errors/redactToShape'
import { noopLogger, type RuntimeLogger } from '../host'
import type { AgentLoopHooks, ToolExecutionStartEvent } from '../types/aiSdk'

function defaultPerfNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

export interface HookRunnerOptions {
  readonly logger?: RuntimeLogger
  readonly perfNow?: () => number
}

export function createHookRunner(options: HookRunnerOptions = {}) {
  const logger = options.logger ?? noopLogger
  const perfNow = options.perfNow ?? defaultPerfNow

  async function safeCall<F extends (...args: never[]) => unknown>(
    name: string,
    cb: F | undefined,
    ...args: Parameters<F>
  ): Promise<Awaited<ReturnType<F>> | undefined> {
    if (!cb) return undefined
    try {
      return (await cb(...args)) as Awaited<ReturnType<F>>
    } catch (err) {
      logger.warn(`hook ${name} threw`, { error: err })
      return undefined
    }
  }

  function wrapForwardedHook<F extends (...args: never[]) => unknown>(name: string, fn: F | undefined): F | undefined {
    if (!fn) return undefined
    return ((...args: Parameters<F>) => safeCall(name, fn, ...args)) as F
  }

  function wrapToolsWithExecutionHooks(tools: ToolSet | undefined, hooks: AgentLoopHooks): ToolSet | undefined {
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
        execute: async (input: unknown, execOptions) => {
          const startEvent: ToolExecutionStartEvent = {
            callId: execOptions.toolCallId,
            toolName: name,
            input,
            messages: execOptions.messages
          }
          await safeCall('onToolExecutionStart', hooks.onToolExecutionStart, startEvent)

          const startTime = perfNow()
          try {
            const output = await originalExecute(input, execOptions)
            const durationMs = perfNow() - startTime
            await safeCall('onToolExecutionEnd', hooks.onToolExecutionEnd, {
              ...startEvent,
              durationMs,
              toolOutput: { type: 'tool-result', output }
            })
            return output
          } catch (error) {
            const durationMs = perfNow() - startTime
            if (!execOptions.abortSignal?.aborted) {
              logger.warn('Tool execution failed', {
                toolName: name,
                toolCallId: execOptions.toolCallId,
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

  return { safeCall, wrapForwardedHook, wrapToolsWithExecutionHooks }
}

const defaultRunner = createHookRunner()

export const safeCall = defaultRunner.safeCall
export const wrapForwardedHook = defaultRunner.wrapForwardedHook
export const wrapToolsWithExecutionHooks = defaultRunner.wrapToolsWithExecutionHooks
