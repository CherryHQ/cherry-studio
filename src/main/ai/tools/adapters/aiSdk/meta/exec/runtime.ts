import type { ToolExecutionOptions, ToolResultOutput } from '@ai-sdk/provider-utils'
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

/**
 * One nested dispatch captured on the host, before its result crosses to
 * the cell. Promotion/projection decisions in `tool_exec` match the cell's
 * return value against these captures — a value the host actually produced
 * — instead of guessing from the return value's shape, which both misses
 * valid mixed MCP content and misreads ordinary cell objects that merely
 * look like MCP results.
 */
interface NestedCapture {
  /** Canonical JSON of the host result; `undefined` when unmatchable (cycle, bigint, …). */
  canonical: string | undefined
  /**
   * The host result, retained only so the matched capture can be projected
   * after the cell finishes. `undefined` when unmatchable (never promoted).
   * The nested formatter is NOT run at dispatch time: formatters can be
   * expensive (e.g. re-reading saved image files and base64-encoding them),
   * and most nested results are intermediate values the cell discards.
   */
  output: unknown
  /** Parsed params the nested formatter must see (defaults/coercions applied). */
  input: Record<string, unknown>
  /** Inner tool-call id handed to the nested formatter. */
  toolCallId: string
  /** The nested tool's model formatter, invoked only for the matched capture. */
  toModelOutput?: ToolEntry['tool']['toModelOutput']
  /** Present when the host result is an MCP App result. */
  mcpApp?: NonNullable<ExecResult['mcpApp']>
}

export async function runExec(code: string, ctx: ExecRuntimeContext): Promise<ExecResult> {
  // Host-captured trusted terminal failure from a nested tool (see
  // `localToolTerminalOutcome`). Identity branding cannot survive worker
  // transfer, so capture the failure here — before the result crosses to the
  // cell — and let `tool_exec` re-brand its outer output with it. Independent
  // of the cell's return value: a cell that swallows the failure still stops.
  let capturedTerminalFailure: ExecResult['terminalFailure']
  // Every nested dispatch, host-captured for post-run matching against the
  // cell's return value (see `NestedCapture`). MCP App promotion and the
  // typed model projection apply only to the capture the cell returned
  // unchanged — never to the first App seen, and never to a filtered
  // derivative whose intermediate envelope must stay inside the cell.
  const captures: NestedCapture[] = []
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
        const canonical = canonicalJson(output)
        const capture: NestedCapture = {
          canonical,
          // Only a matchable capture can ever be projected, so only it
          // retains the host output (see `NestedCapture.output`).
          output: canonical !== undefined ? output : undefined,
          input: finalParams,
          toolCallId: `${ctx.parentOptions.toolCallId}::exec::${requestId}`,
          toModelOutput: entry.tool.toModelOutput
        }
        if (hasMcpAppResult(output)) {
          const appResult = output as {
            content?: unknown
            structuredContent?: unknown
            _meta?: unknown
            metadata?: unknown
          }
          capture.mcpApp = {
            toolName: name,
            metadata: appResult.metadata,
            content: appResult.content,
            ...(appResult.structuredContent !== undefined && { structuredContent: appResult.structuredContent }),
            ...(appResult._meta !== undefined && { _meta: appResult._meta })
          }
        }
        captures.push(capture)
        return output
      } finally {
        combined?.cleanup()
      }
    }
  })
  // The capture the cell returned unchanged, if any. Matching is by value:
  // worker transfer clones results, so identity cannot survive, but a
  // complete returned result is deep-equal to its host original while a
  // filtered/derived value is not.
  const returnedCanonical = canonicalJson(result.result)
  const matched =
    returnedCanonical !== undefined ? captures.find((capture) => capture.canonical === returnedCanonical) : undefined
  // Only now — for the one capture the cell returned unchanged — run the
  // inner tool's model projection, on the host with the parsed input: the
  // same delegation `tool_invoke` performs and native dispatch applies.
  // Intermediate results the cell filtered/discarded never pay the
  // formatter cost (file re-reads, base64 encoding, …). A formatter
  // failure just leaves the match without a projection; the JSON
  // fallback in `tool_exec` then applies.
  let modelOutput: ToolResultOutput | undefined
  if (matched?.toModelOutput) {
    try {
      modelOutput = await matched.toModelOutput({
        toolCallId: matched.toolCallId,
        input: matched.input,
        output: matched.output
      })
    } catch {
      modelOutput = undefined
    }
  }
  return {
    ...result,
    ...(capturedTerminalFailure && { terminalFailure: capturedTerminalFailure }),
    ...(matched?.mcpApp && { mcpApp: matched.mcpApp }),
    ...(modelOutput && { modelOutput })
  }
}

/**
 * Canonical JSON for capture matching: sorted object keys, `undefined` /
 * function / symbol values dropped like `JSON.stringify`, `Date`/`Map`/`Set`
 * tagged so distinct values cannot collide as `{}`. Returns `undefined`
 * for values that cannot be matched safely (cycles, bigint) — those never
 * promote or project, they fall back to the ordinary JSON output.
 */
function canonicalJson(value: unknown): string | undefined {
  const seen = new Set<object>()
  const encode = (input: unknown): string | undefined => {
    if (input === null) return 'null'
    switch (typeof input) {
      case 'string':
      case 'boolean':
        return JSON.stringify(input)
      case 'number':
        return Number.isFinite(input) ? String(input) : 'null'
      case 'bigint':
        return undefined
      case 'undefined':
      case 'function':
      case 'symbol':
        return 'undefined'
      case 'object':
        break
      default:
        return undefined
    }
    if (input instanceof Date) return JSON.stringify({ $date: input.toISOString() })
    if (seen.has(input)) return undefined
    seen.add(input)
    try {
      if (Array.isArray(input)) {
        const items: string[] = []
        for (const item of input) {
          const encoded = encode(item)
          if (encoded === undefined) return undefined
          items.push(encoded === 'undefined' ? 'null' : encoded)
        }
        return `[${items.join(',')}]`
      }
      if (input instanceof Map) {
        const entries: string[] = []
        for (const [key, entryValue] of input) {
          const encodedKey = encode(key)
          const encodedValue = encode(entryValue)
          if (encodedKey === undefined || encodedValue === undefined) return undefined
          entries.push(`[${encodedKey},${encodedValue}]`)
        }
        return `{"$map":[${entries.join(',')}]}`
      }
      if (input instanceof Set) {
        const values: string[] = []
        for (const entryValue of input) {
          const encoded = encode(entryValue)
          if (encoded === undefined) return undefined
          values.push(encoded)
        }
        return `{"$set":[${values.join(',')}]}`
      }
      const parts: string[] = []
      for (const key of Object.keys(input).sort()) {
        const encoded = encode((input as Record<string, unknown>)[key])
        if (encoded === undefined) return undefined
        if (encoded === 'undefined') continue
        parts.push(`${JSON.stringify(key)}:${encoded}`)
      }
      return `{${parts.join(',')}}`
    } finally {
      seen.delete(input)
    }
  }
  const encoded = encode(value)
  return encoded === undefined || encoded === 'undefined' ? undefined : encoded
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
