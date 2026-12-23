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

import type { CallToolResult } from '@modelcontextprotocol/client'
import { type Tool, tool } from 'ai'
import * as z from 'zod'

import { markTrustedLocalToolTerminalFailure } from '@main/ai/runtime/aiSdk'

import { mcpResultToModelOutput } from '../mcp/utils'
import type { ToolRegistry } from '../registry'
import { runExec } from './exec/runtime'

export const TOOL_EXEC_TOOL_NAME = 'tool_exec'

const MCP_CONTENT_BLOCK_TYPES: ReadonlySet<string> = new Set(['text', 'image', 'audio', 'resource'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a cell's return value is a complete MCP `CallToolResult` (the
 * direct-dispatch shape the MCP adapter returns). Every content block must
 * be a known MCP block type so arbitrary application objects that merely
 * carry a `content` field are not reinterpreted as MCP results.
 */
function isMcpCallResult(value: unknown): value is CallToolResult {
  return (
    isRecord(value) &&
    Array.isArray(value.content) &&
    value.content.length > 0 &&
    value.content.every(
      (item) => isRecord(item) && typeof item.type === 'string' && MCP_CONTENT_BLOCK_TYPES.has(item.type)
    )
  )
}

export function createToolExecTool(registry: ToolRegistry): Tool {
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
      const output = {
        result: result.result,
        ...(result.logs && result.logs.length > 0 ? { logs: result.logs } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.isError ? { isError: true } : {}),
        // A nested MCP App result arrives host-captured (`mcpApp`): its app
        // metadata would otherwise sit under `result`, where the renderer's
        // app-card scan and `mcpAppLaunch` (both reading top-level metadata)
        // cannot see it. Re-promote the captured content/metadata to the
        // outer output's top level, mirroring a direct dispatch.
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
      return result.terminalFailure ? markTrustedLocalToolTerminalFailure(output) : output
    },
    // When the cell returns a complete nested MCP result, present it to the
    // model exactly as a direct dispatch would (`mcpResultToModelOutput`):
    // a screenshot's image block becomes a typed image attachment instead
    // of base64 JSON the default projection would serialize into context.
    // Captured logs stay visible ahead of the result.
    toModelOutput: ({ output }) => {
      const record = isRecord(output) ? output : undefined
      const nested = record?.result
      if (!isMcpCallResult(nested)) return { type: 'json', value: output }
      const serverId =
        isRecord(nested.metadata) && typeof nested.metadata.serverId === 'string' ? nested.metadata.serverId : undefined
      const modelOutput = mcpResultToModelOutput(nested, serverId)
      const logs = Array.isArray(record?.logs) ? record.logs.filter((l): l is string => typeof l === 'string') : []
      if (logs.length === 0) return modelOutput
      const prefix = `logs:\n${logs.join('\n')}`
      if (modelOutput.type === 'content')
        return { type: 'content', value: [{ type: 'text', text: prefix }, ...modelOutput.value] }
      if (modelOutput.type === 'text') return { type: 'text', value: `${prefix}\n${modelOutput.value}` }
      return modelOutput
    }
  })
}
