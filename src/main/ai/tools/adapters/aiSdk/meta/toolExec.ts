/**
 * `tool_exec` meta-tool — runs a snippet of JavaScript in a worker thread
 * that can call any registered tool through `tools.invoke`. The replacement
 * for the legacy hub server's `exec`. Useful for fan-out over many MCP
 * tools, light data shaping, and conditional flows that would otherwise
 * need N model round-trips.
 *
 * The worker thread is NOT a security sandbox (see `codeMode/runtime.ts`):
 * model-authored code runs with `require`/`process` reach. The cell is
 * therefore approval-gated (`needsApproval` always true) — the SDK pauses on an
 * approval card showing the exact code, and the user approves each cell
 * before it runs. Code Mode opt-in (per-assistant) only controls whether
 * this tool is exposed at all; it is not a substitute for per-cell consent.
 *
 * Globals available inside the user's code:
 *   tools.invoke(name, params)      — call any registered tool, await its result
 *   tools.log(level, msg, fields?)  — structured log entry
 *   parallel(...promises)           — Promise.all
 *   settle(...promises)             — Promise.allSettled
 *   console.log/info/warn/error/debug (captured)
 *
 * The user MUST `return` the final value. Hard timeout: 60s.
 */

import type { ToolResultOutput } from '@ai-sdk/provider-utils'
import { type Tool, tool } from 'ai'
import * as z from 'zod'

import { markTrustedLocalToolTerminalFailure, recordTrustedLocalToolTerminalFailure } from '@main/ai/runtime/aiSdk'
import { hasMcpAppResult } from '@shared/types/mcpApp'

import { getRequestContext } from '../context'
import { mcpResultToModelOutput } from '../mcp/utils'
import type { ToolRegistry } from '../registry'
import { runExec } from './exec/runtime'

export const TOOL_EXEC_TOOL_NAME = 'tool_exec'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Prepend captured cell logs to a model projection, whatever its shape. */
function withLogs(output: ToolResultOutput, logs: string[]): ToolResultOutput {
  if (logs.length === 0) return output
  const prefix = `logs:\n${logs.join('\n')}`
  if (output.type === 'content') return { type: 'content', value: [{ type: 'text', text: prefix }, ...output.value] }
  if (output.type === 'text' || output.type === 'error-text') return { ...output, value: `${prefix}\n${output.value}` }
  if (output.type === 'json' || output.type === 'error-json')
    // JSON projections have no text channel to prepend to — carry the logs
    // as a sibling field (the same shape the unmatched fallback below
    // uses) instead of silently discarding the cell's diagnostics.
    return { ...output, value: { logs, result: output.value } }
  return output
}

/** Copy of an App result envelope without its private `_meta`/`metadata`. */
function omitAppMetadata(result: Record<string, unknown>): Record<string, unknown> {
  const { _meta, metadata: _metadata, ...rest } = result
  return rest
}

export function createToolExecTool(registry: ToolRegistry): Tool {
  // Per-call host-computed model projection (see the exec adapter's nested
  // captures), keyed by toolCallId like `tool_invoke`'s parsed-params cache:
  // `toModelOutput` receives only the serialized outer output, so the
  // matched capture's projection — computed on the host through the inner
  // tool's own formatter — is handed over here instead of being re-derived
  // from the cell's return shape.
  const modelOutputByCallId = new Map<string, ToolResultOutput>()
  return tool({
    description:
      'Execute JavaScript that orchestrates multiple tool calls in one round. Use `tools.invoke(name, params)` to call any tool. ' +
      'You MUST explicitly `return` the final value. Available helpers: `parallel(...)`, `settle(...)`, `console.*`, `tools.log(level, msg, fields?)`. ' +
      'The user must approve each cell before it runs.',
    // Per-cell approval gate: the worker is not a security sandbox, so
    // untrusted model-authored code must not run on exposure alone. The SDK
    // surfaces an approval card with this cell's exact `code` input and only
    // dispatches `execute` after the user approves. Unconditional by design
    // (this is a meta-tool, not an MCP source tool deriving consent).
    needsApproval: async () => true,
    inputSchema: z.object({
      code: z
        .string()
        .describe(
          'JavaScript body, runs inside an async wrapper (you can `await` directly). MUST `return` the final value.'
        )
    }),
    execute: async ({ code }, options) => {
      const result = await runExec(code, { registry, parentOptions: options })
      if (result.modelOutput) modelOutputByCallId.set(options.toolCallId, result.modelOutput)
      const output = {
        result: result.result,
        ...(result.logs && result.logs.length > 0 ? { logs: result.logs } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.isError ? { isError: true } : {}),
        // A nested MCP App result arrives host-captured (`mcpApp`) — only
        // when the cell returned that exact result unchanged. Its app
        // metadata would otherwise sit under `result`, where the renderer's
        // app-card scan and `mcpAppLaunch` (both reading top-level metadata)
        // cannot see it. Re-promote the captured content/metadata to the
        // outer output's top level, mirroring a direct dispatch. A cell
        // that filtered the App result gets no promotion, so no card is
        // advertised whose launch identity cannot be validated.
        ...(result.mcpApp
          ? {
              content: result.mcpApp.content,
              ...(result.mcpApp.structuredContent !== undefined && {
                structuredContent: result.mcpApp.structuredContent
              }),
              ...(result.mcpApp._meta !== undefined && { _meta: result.mcpApp._meta }),
              metadata: result.mcpApp.metadata
            }
          : {}),
        // A nested trusted terminal failure (host-captured before worker
        // transfer stripped its brand) must still stop the loop. Re-brand
        // the outer output in the terminal shape so tool-loop termination —
        // which only sees this step's tool results — recognizes it.
        ...(result.terminalFailure
          ? {
              error: result.terminalFailure.error,
              terminal: true as const,
              retryable: false as const,
              ...(result.terminalFailure.userMessage && { userMessage: result.terminalFailure.userMessage }),
              ...(result.terminalFailure.i18nKey && { i18nKey: result.terminalFailure.i18nKey })
            }
          : {})
      }
      if (result.terminalFailure) {
        recordTrustedLocalToolTerminalFailure(
          getRequestContext(options)?.requestId,
          options.toolCallId,
          result.terminalFailure
        )
        return markTrustedLocalToolTerminalFailure(output)
      }
      return output
    },
    // Present the cell's return value to the model exactly as a direct
    // dispatch of the nested tool would — but only when the cell returned a
    // host-captured result unchanged, in which case the host already
    // computed that projection through the inner tool's `toModelOutput`
    // (typed MCP media instead of base64 JSON, App-private metadata
    // filtered, captured logs ahead of the result). Anything else — a
    // filtered count, a shaped object, an ordinary application value — is
    // the cell's own return and goes through the ordinary JSON projection
    // with every field intact and any promoted App envelope stripped, so
    // intermediate results the cell kept inside never re-enter context.
    toModelOutput: ({ toolCallId, output }) => {
      const captured = modelOutputByCallId.get(toolCallId)
      modelOutputByCallId.delete(toolCallId)
      const record = isRecord(output) ? output : undefined
      const logs = Array.isArray(record?.logs) ? record.logs.filter((l): l is string => typeof l === 'string') : []
      if (!captured) {
        if (!record) return { type: 'json', value: output }
        // No host capture: this tool-call was already completed in an
        // earlier step (e.g. replayed on the next user turn through a
        // freshly constructed `tool_exec`), so the transient cache above
        // has nothing for it. The retained raw result under `result` may
        // still be a complete MCP App envelope — its `_meta`/`metadata`
        // (app invocation identity) must not re-enter context just because
        // the top-level promoted copies were stripped. Identify that case
        // by the promoted top-level metadata the host wrote at execute
        // time, or by the retained result claiming App identity itself,
        // and re-derive the direct-dispatch projection for its content.
        const nested = isRecord(record.result) ? record.result : undefined
        const isAppResult = nested !== undefined && (hasMcpAppResult(record) || hasMcpAppResult(nested))
        // Prefer the promoted top-level content when present: it is the copy
        // in the recognized media position that persistence externalization,
        // hydration and the outbound media budget processed, whereas the
        // copy retained under `result` bypassed all of it — projecting the
        // nested copy would re-expand media the budget omitted/compacted.
        // The promoted envelope carries no private metadata of its own
        // beyond what the formatter filters, and passing only its
        // content/structuredContent keeps the nested copy out entirely.
        const promoted = Array.isArray(record.content) && record.content.length > 0 ? record : undefined
        const appSource = promoted ?? (Array.isArray(nested?.content) ? nested : undefined)
        if (isAppResult && appSource) {
          const metadata = isRecord(record.metadata)
            ? record.metadata
            : isRecord(nested?.metadata)
              ? nested.metadata
              : undefined
          const serverId = typeof metadata?.serverId === 'string' ? metadata.serverId : undefined
          const envelope =
            appSource === promoted
              ? { content: record.content, structuredContent: record.structuredContent }
              : appSource
          return withLogs(
            mcpResultToModelOutput(envelope as unknown as Parameters<typeof mcpResultToModelOutput>[0], serverId),
            logs
          )
        }
        const {
          content: _content,
          structuredContent: _structured,
          _meta,
          metadata: _metadata,
          result,
          ...rest
        } = record
        const safeResult = isAppResult && nested ? omitAppMetadata(nested) : result
        return { type: 'json', value: 'result' in record ? { ...rest, result: safeResult } : rest }
      }
      return withLogs(captured, logs)
    }
  })
}
