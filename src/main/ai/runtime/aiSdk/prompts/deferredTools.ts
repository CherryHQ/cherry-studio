import type { ToolEntry } from '../../../tools/adapters/aiSdk/types'

const DEFERRED_TOOLS_HEADER = `<deferred-tools>
Some tools are not loaded inline. Discover and call them through the meta-tools below.

<usage>
1. \`tool_search({ query?, namespace?, verbose? })\` — discover tools, grouped by namespace (e.g. \`web\`, \`kb\`, \`mcp:<server>\`). This is tool discovery, NOT web search. Pass \`verbose: true\` to include full input schemas.
2. \`tool_inspect({ name })\` — fetch a tool JSDoc signature to confirm its parameter names and shapes. Optional, but inspecting first (or searching with \`verbose: true\`) saves a round-trip.
3. \`tool_invoke({ name, params })\` — call a single tool. If you call one you haven't inspected, or pass params that don't match its signature, the call returns that tool's signature — read it and call again with corrected params.
</usage>`

const CODE_MODE_BODY = `\`tool_exec({ code })\` — Code Mode (opt-in): run JavaScript that chains multiple tool calls in one round via \`tools.invoke(name, params)\`. Prefer it for fan-out over many tools, filtering large results, or conditional flows that would otherwise need N round-trips. Return only the final filtered value with \`return\`; intermediate tool results stay in the cell, but your return value and anything you log (\`console.*\` / \`tools.log\`) re-enter context, so log sparingly. Return a tool's complete result unchanged when its typed media or interactive card must reach the user — a filtered derivative carries neither. Helpers: \`parallel(...)\`, \`settle(...)\`, \`console.*\`, \`tools.log(level, msg, fields?)\`. Tools that need user approval cannot run inside \`tool_exec\` — call those directly. Each \`tool_exec\` cell itself also needs the user's approval before it runs.`

// Emitted-prompt routing for citable lookups: nested web/KB calls return only
// through the outer `tool_exec` result, so citations.ts cannot resolve their
// IDs. The deferred-pool variant can name `tool_invoke` (it is injected); the
// code-mode-only variant must not (it is never injected without a pool).
const CODE_MODE_CITATION_WITH_INVOKE = ` Web/KB lookups run inside \`tool_exec\` do not produce citations — call those via \`tool_invoke\` or directly when you need citations.`
const CODE_MODE_CITATION_DIRECT = ` Web/KB lookups run inside \`tool_exec\` do not produce citations — call those directly when you need citations.`

const CODE_MODE_USAGE = `4. ${CODE_MODE_BODY}${CODE_MODE_CITATION_WITH_INVOKE}`

/**
 * Code Mode with no deferred pool: there is nothing to search, inspect, or
 * invoke, so name only `tool_exec` — advertising the other three meta-tools
 * would waste model calls on tools that were never injected.
 *
 * NOTE: citable web/KB lookups run inside `tool_exec` return only through the
 * outer `tool_exec` result, so `renderer/utils/message/citations.ts` cannot
 * resolve their IDs. The emitted `<code-mode>` prompt routes those lookups to
 * direct calls (the only citable route without a deferred pool); the deferred
 * variant additionally names `tool_invoke`.
 */
const CODE_MODE_ONLY_HEADER = `<code-mode>
Code Mode (opt-in) is enabled. Chain multiple tool calls in one round through a single cell.

<usage>
1. ${CODE_MODE_BODY}${CODE_MODE_CITATION_DIRECT}
</usage>`

/**
 * Build the deferred-tools system-prompt section. Includes a per-namespace
 * inventory so the model knows where to drill down without an exploratory
 * `tool_search()` round-trip.
 *
 * Wrapped in XML tags for parser-friendly structure (recommended by
 * Anthropic; tolerated well by other providers).
 */
export function getDeferredToolsSystemPrompt(
  deferredEntries: readonly ToolEntry[] = [],
  codeModeEnabled = false
): string {
  if (deferredEntries.length === 0) {
    if (!codeModeEnabled) return `${DEFERRED_TOOLS_HEADER}\n</deferred-tools>`
    return `${CODE_MODE_ONLY_HEADER}\n</code-mode>`
  }

  const header = codeModeEnabled
    ? `${DEFERRED_TOOLS_HEADER}\n\n<usage>\n${CODE_MODE_USAGE}\n</usage>`
    : DEFERRED_TOOLS_HEADER
  if (deferredEntries.length === 0) return `${header}\n</deferred-tools>`

  const counts = new Map<string, number>()
  for (const entry of deferredEntries) {
    // Label, not `namespace` — MCP namespaces are opaque server ids.
    const label = entry.namespaceLabel ?? entry.namespace
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const lines = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ns, n]) => `  <namespace name="${ns}" count="${n}"/>`)

  return `${header}

<namespaces>
${lines.join('\n')}
</namespaces>
</deferred-tools>`
}
