import { createHash } from 'node:crypto'

import { application } from '@application'
import { CHERRY_MCP_SERVER, listBuiltinToolPolicies } from '@main/ai/toolApproval/builtinToolPolicy'
import { t } from '@main/i18n'
import { normalizePiDisabledToolId } from '@shared/ai/piBuiltinTools'
import { LEGACY_DSH_TOOL_PREFIX } from '@shared/ai/retiredAgentRuntime'
import { buildFunctionCallToolName, toCamelCase } from '@shared/ai/tools/mcpToolName'

import type { PiConnectionSnapshot } from './piConnectionSignature'
import { buildPiMcpToolName } from './piMcpExtension'

/** Read-only identity compatibility for disabled tools persisted by the retired DSH runtime. */
export function legacyDisabledToolId(serverName: string, toolName: string): string {
  const wireName = `mcp__${serverName}__${toolName}`
  if (/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(wireName)) return `${LEGACY_DSH_TOOL_PREFIX}${wireName}`
  const prefix = `mcp__${toCamelCase(serverName)}__${toCamelCase(toolName)}`.replace(/[^A-Za-z0-9_-]/g, '')
  const hash = createHash('sha256').update(`${serverName}\0${toolName}`).digest('hex').slice(0, 12)
  const safePrefix = /^[A-Za-z_]/.test(prefix) ? prefix : `mcp_${prefix}`
  return `${LEGACY_DSH_TOOL_PREFIX}${safePrefix.slice(0, 50)}_${hash}`
}

export function assertLegacyDisabledToolsResolved(unresolved: ReadonlySet<string>): void {
  if (unresolved.size) throw new Error(t('agent.session.pi.legacy_tool_policy_unresolved'))
}

/** Resolve persisted disabled tool IDs (including retired `legacy-dsh:` markers) against the active MCP catalog. */
export function resolvePiDisabledTools(
  disabledTools: string[] | undefined | null,
  snapshot: Pick<PiConnectionSnapshot, 'mcpServerSnapshots'>
): Set<string> {
  const disabled = new Set((disabledTools ?? []).map(normalizePiDisabledToolId))
  const unresolved = new Set([...disabled].filter((name) => name.startsWith(LEGACY_DSH_TOOL_PREFIX)))
  const legacyTools: Array<{ ids: string[]; nameAlias?: string; piName: string }> = listBuiltinToolPolicies({
    mountedServers: new Set(Object.values(CHERRY_MCP_SERVER))
  }).map((tool) => ({
    ids: [legacyDisabledToolId(tool.serverName, tool.toolName)],
    piName: buildPiMcpToolName(tool.serverName, tool.toolName)
  }))
  const catalog = application.get('McpCatalogService')
  for (const [namespace, server] of snapshot.mcpServerSnapshots) {
    if (!server) continue
    const tools = catalog.listTools(server.id, { includeDisabled: false })
    const names = tools.map((tool) => buildPiMcpToolName(server.id, tool.name))
    for (const tool of tools) {
      const name = buildPiMcpToolName(server.id, tool.name)
      const piName = buildPiMcpToolName(server.id, tool.name, names.indexOf(name) !== names.lastIndexOf(name))
      legacyTools.push({
        ids: [legacyDisabledToolId(namespace, tool.name), legacyDisabledToolId(server.id, tool.name)],
        nameAlias: legacyDisabledToolId(server.name, tool.name),
        piName
      })
      if (
        disabled.has(buildFunctionCallToolName(server.name, tool.name)) ||
        disabled.has(`mcp__${server.id}__${tool.name}`)
      ) {
        disabled.add(piName)
      }
    }
  }
  for (const id of unresolved) {
    // DSH used the configured namespace; display-name aliases are only safe when unambiguous.
    const exact = legacyTools.filter((tool) => tool.ids.includes(id))
    const matches = exact.length ? exact : legacyTools.filter((tool) => tool.nameAlias === id)
    const piNames = new Set(matches.map((tool) => tool.piName))
    if (piNames.size !== 1) continue
    for (const name of piNames) disabled.add(name)
    unresolved.delete(id)
  }
  assertLegacyDisabledToolsResolved(unresolved)
  return disabled
}
