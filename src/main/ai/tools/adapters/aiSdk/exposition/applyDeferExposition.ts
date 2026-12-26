/**
 * Apply defer-based tool exposition to a per-request ToolSet.
 *
 * Decides which entries are deferred (via {@link shouldDefer}) and rebuilds
 * the ToolSet so the model sees:
 *   - non-deferred entries inline, exactly as before
 *   - `tool_search` + `tool_inspect` + `tool_invoke` meta-tools when at least
 *     one entry is deferred, so the deferred set is still discoverable /
 *     inspectable / callable
 *
 * Returns the deferred entries alongside the rebuilt ToolSet so callers
 * (system-prompt assembly, observability) can introspect what's hidden
 * behind the meta-tools without re-running `shouldDefer`.
 */

import type { ToolSet } from 'ai'

import { createToolExecTool, TOOL_EXEC_TOOL_NAME } from '../meta/toolExec'
import { createToolInspectTool, TOOL_INSPECT_TOOL_NAME } from '../meta/toolInspect'
import { createToolInvokeTool, TOOL_INVOKE_TOOL_NAME } from '../meta/toolInvoke'
import { createToolSearchTool, TOOL_SEARCH_TOOL_NAME } from '../meta/toolSearch'
import type { ToolRegistry } from '../registry'
import type { ToolEntry } from '../types'
import { shouldDefer } from './shouldDefer'

export interface ApplyDeferExpositionResult {
  tools: ToolSet | undefined
  deferredEntries: ToolEntry[]
}

export interface ApplyDeferExpositionOptions {
  /**
   * Opt-in Code Mode (issue #25379, per-assistant `enableCodeMode`).
   * Forces deferral of `auto` tools and injects `tool_exec` so the model can
   * chain calls in one JS cell. Approval-gated tools stay inline and are
   * refused inside `tool_exec` / `tool_invoke`.
   */
  readonly codeModeEnabled?: boolean
}

export async function applyDeferExposition(
  tools: ToolSet | undefined,
  registry: ToolRegistry,
  contextWindow: number | undefined,
  options?: ApplyDeferExpositionOptions
): Promise<ApplyDeferExpositionResult> {
  if (!tools || Object.keys(tools).length === 0) return { tools, deferredEntries: [] }

  const candidateEntries = Object.keys(tools)
    .map((name) => registry.getByName(name))
    .filter((e): e is NonNullable<typeof e> => e !== undefined)

  // Approval-gated tools are kept out of the deferred set at their source: each entry carries
  // `defer: 'never'` when force-prompt (see `mcp/mcpTools.ts`), so the SDK's native gate fires on
  // the inline tool. `tool_invoke` / `tool_exec` still guard at execution time as the runtime
  // backstop for the `registry.getByName(any-name)` vector.
  const codeModeEnabled = options?.codeModeEnabled === true
  const { deferredNames } = await shouldDefer(candidateEntries, contextWindow, {
    forceDeferAuto: codeModeEnabled
  })
  if (deferredNames.size === 0 && !codeModeEnabled) return { tools, deferredEntries: [] }

  // Per-request scope for the meta-tools: every tool the request exposed (inline or deferred).
  // `tool_invoke` / `tool_inspect` reach the process-wide registry, so without this they could
  // resolve user-owned tools `applies()` excluded for this request. Captured before the meta-tools
  // are added below — they don't address themselves.
  const allowedNames = new Set(Object.keys(tools))

  // Shared per-request inspect-before-invoke ledger: `tool_inspect` (and a verbose `tool_search`)
  // record the tools whose signature the model has seen; `tool_invoke` requires membership before
  // running one. The ledger persists across every step of one streamText loop and resets per
  // request — the model confirms a tool's schema once per request, not once per turn.
  const inspectedNames = new Set<string>()

  const inlineTools: ToolSet = {}
  for (const [name, entry] of Object.entries(tools)) {
    if (!deferredNames.has(name)) inlineTools[name] = entry
  }
  if (deferredNames.size > 0) {
    inlineTools[TOOL_SEARCH_TOOL_NAME] = createToolSearchTool(registry, deferredNames, inspectedNames)
    inlineTools[TOOL_INSPECT_TOOL_NAME] = createToolInspectTool(registry, allowedNames, inspectedNames)
    inlineTools[TOOL_INVOKE_TOOL_NAME] = createToolInvokeTool(registry, allowedNames, inspectedNames)
  }
  // Opt-in Code Mode only: `tool_exec` chains eligible calls in one JS cell and
  // returns just the filtered result. Kept behind the explicit per-assistant
  // switch — it runs model-authored code with full registry access in a worker
  // thread, a privilege surface the default path deliberately avoids — and the
  // cell itself is approval-gated (`needsApproval` in `toolExec.ts`), so
  // exposure alone never runs unapproved code.
  if (codeModeEnabled) {
    inlineTools[TOOL_EXEC_TOOL_NAME] = createToolExecTool(registry)
  }
  const deferredEntries = candidateEntries.filter((e) => deferredNames.has(e.name))
  return { tools: inlineTools, deferredEntries }
}
