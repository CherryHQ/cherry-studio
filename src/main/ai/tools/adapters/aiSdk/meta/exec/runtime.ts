import type { ToolExecutionOptions } from '@ai-sdk/provider-utils'
import { asSchema } from 'ai'

import { getTrustedLocalToolTerminalFailure } from '@main/ai/runtime/aiSdk'
import { type ExecResult, runExecCode } from '@main/ai/tools/codeMode/runtime'
import { hasMcpAppResult } from '@shared/types/mcpApp'

import { isApprovalGated } from '../../isApprovalGated'
import type { ToolRegistry } from '../../registry'
import type { ToolEntry } from '../../types'
import { DIRECT_ONLY_TOOL_NAMES, directOnlyRefusal } from '../directOnlyTools'
import { buildToolStub } from '../schemaStub'

export type { ExecResult }

export interface ExecRuntimeContext {
  registry: ToolRegistry
  parentOptions: ToolExecutionOptions
}

export async function runExec(code: string, ctx: ExecRuntimeContext): Promise<ExecResult> {
  // Host-captured trusted terminal failure from a nested tool (see
  // `localToolTerminalOutcome`). Identity branding cannot survive worker
  // transfer, so capture the failure here — before the result crosses to the
  // cell — and let `tool_exec` re-brand its outer output with it. Independent
  // of the cell's return value: a cell that swallows the failure still stops.
  let capturedTerminalFailure: ExecResult['terminalFailure']
  // Host-captured MCP App result from a nested tool, mirroring the terminal
  // capture below: the app reference rides nested under the cell's return
  // value once it crosses the worker, where the renderer's app-card scan
  // (which reads top-level output metadata) cannot see it. `tool_exec`
  // re-promotes this captured copy to its outer output.
  let capturedMcpApp: ExecResult['mcpApp']
  const result = await runExecCode(code, {
    abortSignal: ctx.parentOptions.abortSignal,
    async executeTool(name, params, requestId, signal) {
      const entry = ctx.registry.getByName(name)
      if (!entry) throw new Error(`Tool not found: ${name}`)
      if (DIRECT_ONLY_TOOL_NAMES.has(name)) {
        throw directOnlyRefusal(name, 'tool_exec')
      }
      const execute = entry.tool.execute
      if (typeof execute !== 'function') throw new Error(`Tool ${name} has no execute handler`)

      // Parse params through the target tool's input schema FIRST, mirroring
      // the inline dispatch and `tool_invoke` Guard B: schemas may
      // trim/coerce (e.g. kb base ids), so the approval check and the
      // execute below must see the same normalized input the inline path
      // would run — otherwise an input valid inline fails the exact scope
      // check through `tool_exec`.
      const finalParams = await parseToolParams(entry, params ?? {})

      // `tool_exec` cannot pause for an interactive approval card mid-loop. Refuse gated tools so
      // the model calls them inline, where the AI SDK owns the approval lifecycle.
      if (
        await isApprovalGated(entry.tool, {
          input: finalParams,
          toolCallId: ctx.parentOptions.toolCallId,
          messages: ctx.parentOptions.messages,
          experimental_context: ctx.parentOptions.experimental_context
        })
      ) {
        throw new Error(`Tool ${name} requires user approval; call it directly instead of via tool_exec.`)
      }

      // Builtins read cancellation from the request context
      // (`getToolCallContext(options).request.abortSignal`), not from
      // `options.abortSignal`. The child `signal` carries the cell timeout /
      // parent abort, but the context still holds the original request
      // signal — so a timed-out cell would leave e.g. image generation
      // running. Hand the child a context whose signal aborts when either
      // the request or the child signal does.
      const parentContext = ctx.parentOptions.experimental_context
      const isRequestContext =
        typeof parentContext === 'object' && parentContext !== null && 'requestId' in parentContext
      const combined = isRequestContext
        ? combineAbortSignals([requestAbortSignal(ctx.parentOptions), signal])
        : undefined
      try {
        const output = await execute(finalParams, {
          ...ctx.parentOptions,
          toolCallId: `${ctx.parentOptions.toolCallId}::exec::${requestId}`,
          abortSignal: signal,
          ...(combined && {
            experimental_context: withAbortSignal(ctx.parentOptions.experimental_context, combined.signal)
          })
        })
        const terminalFailure = getTrustedLocalToolTerminalFailure(output)
        if (terminalFailure && !capturedTerminalFailure) capturedTerminalFailure = terminalFailure
        if (!capturedMcpApp && hasMcpAppResult(output)) {
          const appResult = output as {
            content?: unknown
            structuredContent?: unknown
            _meta?: unknown
            metadata?: unknown
          }
          capturedMcpApp = {
            toolName: name,
            metadata: appResult.metadata,
            content: appResult.content,
            ...(appResult.structuredContent !== undefined && { structuredContent: appResult.structuredContent }),
            ...(appResult._meta !== undefined && { _meta: appResult._meta })
          }
        }
        return output
      } finally {
        combined?.cleanup()
      }
    }
  })
  return {
    ...result,
    ...(capturedTerminalFailure && { terminalFailure: capturedTerminalFailure }),
    ...(capturedMcpApp && { mcpApp: capturedMcpApp })
  }
}

function requestAbortSignal(options: ToolExecutionOptions): AbortSignal | undefined {
  const context = options.experimental_context
  if (typeof context !== 'object' || context === null || !('requestId' in context)) return undefined
  const signal = (context as { abortSignal?: unknown }).abortSignal
  return signal instanceof AbortSignal ? signal : undefined
}

function withAbortSignal(context: ToolExecutionOptions['experimental_context'], signal: AbortSignal): unknown {
  return { ...(context as Record<string, unknown>), abortSignal: signal }
}

function combineAbortSignals(
  signals: readonly (AbortSignal | undefined)[]
): { signal: AbortSignal; cleanup: () => void } | undefined {
  const present = signals.filter((s): s is AbortSignal => s !== undefined)
  if (present.length === 0) return undefined
  const controller = new AbortController()
  const onAbort = (source: AbortSignal) => () => controller.abort(source.reason)
  const handlers = present.map((s) => ({ signal: s, handler: onAbort(s) }))
  for (const { signal, handler } of handlers) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', handler, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const { signal, handler } of handlers) signal.removeEventListener('abort', handler)
    }
  }
}

/**
 * Validate `params` against the target tool's input schema, returning the
 * parsed value (Zod defaults/coercions applied). Mirrors `tool_invoke` Guard B
 * so the nested dispatch runs the same input the inline path would — schemas
 * without a usable validator (including raw JSON Schema objects, which
 * `asSchema` rejects) pass through unchanged. Throws with the tool signature
 * on mismatch so the model-authored cell can correct and retry.
 */
async function parseToolParams(entry: ToolEntry, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const validate = getSchemaValidator(entry)
  if (!validate) return params

  const result = await validate(params)
  if (result.success) return result.value as Record<string, unknown>

  const stub = await buildToolStub(entry)
  throw new Error(`Invalid params for "${entry.name}": ${result.error.message}\n\nExpected signature:\n${stub}`)
}

/**
 * The target tool schema's validator, if it has one. Raw JSON Schema objects
 * (no `validate` hook, rejected outright by `asSchema`) fall back to
 * `undefined` so the params pass through unchanged.
 */
function getSchemaValidator(entry: ToolEntry) {
  try {
    return asSchema(entry.tool.inputSchema as Parameters<typeof asSchema>[0]).validate
  } catch {
    return undefined
  }
}
