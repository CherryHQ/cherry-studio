/**
 * `tool_inspect` meta-tool — emits a JSDoc stub for a single registered
 * tool: its description and parameter shapes. Optional — `tool_invoke`
 * returns the same signature when called on an unseen tool — but inspecting
 * first lets the model confirm parameters without a guess-and-retry round-trip.
 */

import { type Tool, tool } from 'ai'
import * as z from 'zod'

import type { ToolRegistry } from '../registry'
import { resolveRequestToolName } from '../toolNameAlias'
import { DIRECT_ONLY_TOOL_NAMES, directOnlyRefusal } from './directOnlyTools'
import { buildToolStub } from './schemaStub'

export const TOOL_INSPECT_TOOL_NAME = 'tool_inspect'

/**
 * @param allowedNames per-request tool name set (see `createToolInvokeTool`). Scopes inspection to
 *   the tools this request exposed, so the model can't probe process-wide tools `applies()` excluded.
 * @param inspectedNames shared per-request set of tools whose signature the model has been shown.
 *   `tool_invoke` reads it as its unseen-schema guard; a successful inspect records the name.
 */
export function createToolInspectTool(
  registry: ToolRegistry,
  allowedNames: ReadonlySet<string>,
  inspectedNames: Set<string>
): Tool {
  return tool({
    description:
      'Get a single tool signature as a JSDoc stub — its description and parameter shapes. ' +
      'Use it before `tool_invoke` to confirm parameter names and shapes and avoid a guess-and-retry.',
    inputSchema: z.object({
      name: z.string().describe('Tool name as returned by tool_search')
    }),
    inputExamples: [{ input: { name: 'web_search' } }],
    execute: async ({ name: requestedName }) => {
      // Same protocol-name alias bridge as tool_invoke, so a model can
      // inspect 'nmap_scan' and then invoke it (#24583). Resolution also
      // enforces the per-request allowed set (throws when unresolved).
      const name = resolveRequestToolName(requestedName, allowedNames, (n) => registry.getByName(n)?.tool)
      // Direct-presentation tools stay inline and are refused by
      // `tool_invoke`; inspecting one would only record it as seen and steer
      // the model toward that refused route. Refuse here too, without
      // recording it in the inspected ledger. Checked on the resolved name
      // so an alias landing on a direct-only tool is refused as well.
      if (DIRECT_ONLY_TOOL_NAMES.has(name)) throw directOnlyRefusal(name, 'tool_invoke')
      const entry = registry.getByName(name)
      if (!entry) throw new Error(`Tool not found: ${name}`)
      const stub = await buildToolStub(entry)
      inspectedNames.add(name)
      return stub
    },
    // The stub is documentation, not data — hand it to the model as plain text instead of a
    // JSON-quoted string so it reads as the signature it is.
    toModelOutput: ({ output }) => ({ type: 'text', value: output })
  })
}
