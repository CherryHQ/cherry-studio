import type { ToolExecutionOptions } from '@ai-sdk/provider-utils'
import { asSchema } from 'ai'

import { type ExecResult, runExecCode } from '@main/ai/tools/codeMode/runtime'

import { isApprovalGated } from '../../isApprovalGated'
import type { ToolRegistry } from '../../registry'
import type { ToolEntry } from '../../types'
import { buildToolStub } from '../schemaStub'

export type { ExecResult }

export interface ExecRuntimeContext {
  registry: ToolRegistry
  parentOptions: ToolExecutionOptions
}

export function runExec(code: string, ctx: ExecRuntimeContext): Promise<ExecResult> {
  return runExecCode(code, {
    abortSignal: ctx.parentOptions.abortSignal,
    async executeTool(name, params, requestId, signal) {
      const entry = ctx.registry.getByName(name)
      if (!entry) throw new Error(`Tool not found: ${name}`)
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

      return execute(finalParams, {
        ...ctx.parentOptions,
        toolCallId: `${ctx.parentOptions.toolCallId}::exec::${requestId}`,
        abortSignal: signal
      })
    }
  })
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
