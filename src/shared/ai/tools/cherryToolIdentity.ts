import { buildFunctionCallToolName, parseFunctionCallToolName, toCamelCase } from './mcpToolName'

/**
 * Single source of truth for Cherry-owned tool and built-in MCP server identities
 * shared across main approval policies, runtime tool projectors, and renderer routing.
 */

/** Cherry-owned business-domain MCP servers. Which of them a session mounts depends on the runtime and capabilities. */
export const CHERRY_MCP_SERVER = {
  WORKSPACE: 'workspace',
  KNOWLEDGE: 'knowledge',
  SCHEDULES: 'schedules',
  EXTENSIONS: 'extensions',
  FILES: 'files',
  APP: 'app',
  WEB_SEARCH: 'web-search',
  IMAGE_GENERATION: 'image-generation',
  GEN_UI: 'gen-ui',
  AUTOMATION: 'automation'
} as const

export type CherryMcpServerId = (typeof CHERRY_MCP_SERVER)[keyof typeof CHERRY_MCP_SERVER]

/** Retired built-in MCP server IDs retained for persisted `agent.disabled_tools` and historical message rendering. */
export const LEGACY_CHERRY_MCP_SERVER = {
  CHERRY_TOOLS: 'cherry-tools',
  AGENT_MEMORY: 'agent-memory',
  SKILLS: 'skills',
  MCP_MANAGER: 'mcp-manager',
  ASSISTANT: 'assistant',
  ASSISTANT_FILES: 'assistant-files',
  DOCTOR: 'doctor'
} as const

export type LegacyCherryMcpServerId = (typeof LEGACY_CHERRY_MCP_SERVER)[keyof typeof LEGACY_CHERRY_MCP_SERVER]

export type KnownCherryMcpServerId = CherryMcpServerId | LegacyCherryMcpServerId

function buildAliasMap<T extends string>(ids: readonly T[]): Map<string, T> {
  return new Map(
    ids.flatMap((id) => {
      const underscoreVariant = id.replaceAll('-', '_')
      return underscoreVariant === id
        ? [[id, id] as const]
        : ([
            [id, id],
            [underscoreVariant, id]
          ] as const)
    })
  )
}

const ACTIVE_CHERRY_SERVER_ID_ALIASES = buildAliasMap<CherryMcpServerId>(Object.values(CHERRY_MCP_SERVER))
const KNOWN_CHERRY_SERVER_ID_ALIASES = buildAliasMap<KnownCherryMcpServerId>([
  ...Object.values(CHERRY_MCP_SERVER),
  ...Object.values(LEGACY_CHERRY_MCP_SERVER)
])

const LEGACY_SERVERS_FOR_TOOL: Readonly<Record<`${CherryMcpServerId}/${string}`, readonly LegacyCherryMcpServerId[]>> =
  {
    // workspace
    'workspace/session_list': ['cherry-tools'],
    'workspace/agent_list': ['cherry-tools'],
    'workspace/session_search': ['cherry-tools'],
    'workspace/session_read': ['cherry-tools'],
    'workspace/session_rename': ['cherry-tools'],
    'workspace/session_create': ['cherry-tools'],
    'workspace/delegation_cancel': ['cherry-tools'],
    'workspace/agent_delegate': ['cherry-tools'],
    'workspace/session_deliveries': ['cherry-tools'],
    'workspace/session_send': ['cherry-tools'],
    'workspace/config': ['cherry-tools'],
    'workspace/config_update': ['cherry-tools'],
    'workspace/agent_create': ['cherry-tools'],
    'workspace/assistant_create': ['cherry-tools'],
    'workspace/create_agent': ['assistant'],
    'workspace/create_assistant': ['assistant'],
    'workspace/update_agent': ['assistant'],
    'workspace/memory': ['agent-memory'],
    // knowledge
    'knowledge/kb_list': ['cherry-tools'],
    'knowledge/kb_search': ['cherry-tools'],
    'knowledge/kb_read': ['cherry-tools'],
    'knowledge/kb_manage': ['cherry-tools'],
    // schedules
    'schedules/cron': ['cherry-tools'],
    'schedules/notify': ['cherry-tools'],
    // extensions
    'extensions/install_mcp_server': ['mcp-manager'],
    'extensions/search_skills': ['skills'],
    'extensions/install_skill': ['skills'],
    'extensions/list_mcp_skills': ['skills'],
    'extensions/load_mcp_skill': ['skills'],
    'extensions/read_mcp_skill_file': ['skills'],
    'extensions/mcp_events_list': ['cherry-tools'],
    'extensions/mcp_events_watch': ['cherry-tools'],
    'extensions/mcp_events_unwatch': ['cherry-tools'],
    'extensions/mcp_task_list': ['cherry-tools'],
    'extensions/mcp_task_status': ['cherry-tools'],
    'extensions/mcp_task_cancel': ['cherry-tools'],
    'extensions/cli_list': ['cherry-tools'],
    'extensions/cli_search': ['cherry-tools'],
    'extensions/cli_install': ['cherry-tools'],
    // files
    'files/to_markdown': ['cherry-tools'],
    'files/report_artifacts': ['cherry-tools'],
    'files/read_file': ['assistant-files'],
    'files/save_attachment': ['assistant-files'],
    'files/move_to_trash': ['assistant-files'],
    // app
    'app/navigate': ['assistant'],
    'app/diagnose': ['assistant'],
    'app/product_info': ['assistant'],
    'app/apply_setting': ['assistant'],
    'app/prepare_diagnostic_report': ['assistant'],
    'app/session': ['doctor'],
    'app/read_file': ['doctor'],
    'app/report': ['doctor'],
    'app/data_api': ['doctor'],
    'app/preference': ['doctor'],
    'app/probe_endpoint': ['doctor'],
    'app/doctor_fix': ['doctor'],
    // independent capabilities
    'web-search/web_search': ['cherry-tools'],
    'web-search/web_fetch': ['cherry-tools'],
    'image-generation/generate_image': ['cherry-tools'],
    'gen-ui/render_ui': ['cherry-tools']
  }

const CANONICAL_TARGET_BY_LEGACY_KEY = new Map<string, { server: CherryMcpServerId; tool: string }>()
const CANONICAL_TARGET_BY_LEGACY_CAMEL = new Map<string, { server: CherryMcpServerId; tool: string }>()
for (const [key, legacyServers] of Object.entries(LEGACY_SERVERS_FOR_TOOL)) {
  const slash = key.indexOf('/')
  const server = key.slice(0, slash) as CherryMcpServerId
  const tool = key.slice(slash + 1)
  for (const legacyServer of legacyServers) {
    CANONICAL_TARGET_BY_LEGACY_KEY.set(`${legacyServer}/${tool}`, { server, tool })
    CANONICAL_TARGET_BY_LEGACY_CAMEL.set(`${toCamelCase(legacyServer)}/${toCamelCase(tool)}`, { server, tool })
  }
}

const KNOWN_PREFIX_PATTERN = new RegExp(
  `^mcp__(?:${[...KNOWN_CHERRY_SERVER_ID_ALIASES.keys()]
    .sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})__`
)

const ACTIVE_CAMEL_ALIASES = new Map<string, CherryMcpServerId>(
  Object.values(CHERRY_MCP_SERVER).map((id) => [toCamelCase(id), id])
)

export function isCherryMcpServer(serverId: string): boolean {
  return ACTIVE_CHERRY_SERVER_ID_ALIASES.has(serverId)
}

/** True for both current domain MCP server IDs and retired built-in server IDs (including Pi underscore variants). */
export function isKnownCherryMcpServer(serverId: string): boolean {
  return KNOWN_CHERRY_SERVER_ID_ALIASES.has(serverId)
}

export function builtinToolLabelKey(name: string): string {
  return `agent.tools.builtin.${name}.label`
}

/** Normalize Pi's underscore-sanitized Cherry MCP server IDs (active or legacy) back to hyphenated IDs. */
export function normalizeCherryMcpServerId(serverId: string | undefined): string | undefined {
  if (serverId === undefined) return undefined
  return KNOWN_CHERRY_SERVER_ID_ALIASES.get(serverId) ?? serverId
}

/** Match a wire server ID against a canonical domain server and any legacy server IDs retained for old messages. */
export function matchesCherryServer(
  serverId: string | undefined,
  canonical: CherryMcpServerId,
  legacy: readonly LegacyCherryMcpServerId[] = []
): boolean {
  if (serverId === undefined) return false
  const normalized = normalizeCherryMcpServerId(serverId)
  return normalized === canonical || legacy.some((id) => id === normalized)
}

/** Build the Claude Code / ACP `mcp__<server>__<tool>` wire name without camelCase mangling. */
export function buildRawMcpToolName(serverName: string, toolName: string): string {
  return `mcp__${serverName}__${toolName}`
}

const GATEWAY_TOOL_PATTERN = /^mcp__cherry_studio(?:_[a-f0-9]+)?__([a-z0-9_-]+)__(.+)$/i
const GATEWAY_DOT_TOOL_PATTERN = /^mcp_cherry_studio(?:_[a-f0-9]+)?\.([a-z0-9_-]+)__(.+)$/i
const GATEWAY_COLON_TOOL_PATTERN = /^cherry_studio(?:_[a-f0-9]+)?:([a-z0-9_-]+)__(.+)$/i
const GATEWAY_WIRE_NAME_PATTERN =
  /^(?:mcp__cherry_studio(?:_[a-f0-9]+)?__|mcp_cherry_studio(?:_[a-f0-9]+)?\.|cherry_studio(?:_[a-f0-9]+)?[:/])(.+)$/i
const GATEWAY_DOMAIN_OVERRIDES = new Map<string, string>([
  ['skills', 'skills'],
  ['redaction', CHERRY_MCP_SERVER.APP]
])

/** Extract the raw gateway wire tool name (`<wireName>`) from any `cherry_studio` wire variant. */
export function extractCherryGatewayWireToolName(rawName: string): string | undefined {
  const match = GATEWAY_WIRE_NAME_PATTERN.exec(rawName)
  return match?.[1] || undefined
}

/**
 * Unwrap a single-entry Session MCP Gateway wire name (`mcp__cherry_studio__<domain>__<tool>`,
 * including ACP unique-session suffixes `cherry_studio_<hex>`, dot, and colon variants) back to
 * its canonical built-in MCP name (`mcp__<canonical-domain>__<tool>`).
 */
export function unwrapCherryGatewayToolName(rawName: string): string {
  const match =
    GATEWAY_TOOL_PATTERN.exec(rawName) ??
    GATEWAY_DOT_TOOL_PATTERN.exec(rawName) ??
    GATEWAY_COLON_TOOL_PATTERN.exec(rawName)
  if (!match) return rawName
  const [, rawDomain, tool] = match
  if (!rawDomain || !tool) return rawName
  const lowerDomain = rawDomain.toLowerCase()
  const activeDomain = ACTIVE_CHERRY_SERVER_ID_ALIASES.get(lowerDomain)
  if (activeDomain) return buildRawMcpToolName(activeDomain, tool)
  const overrideDomain = GATEWAY_DOMAIN_OVERRIDES.get(lowerDomain)
  if (overrideDomain) return buildRawMcpToolName(overrideDomain, tool)
  return rawName
}

/** Map a legacy built-in MCP wire name (raw, Pi underscore, gateway, or camelCase) to its canonical domain wire name. */
export function canonicalizeCherryMcpToolName(rawName: string): string {
  const unwrapped = unwrapCherryGatewayToolName(rawName)
  const parts = parseFunctionCallToolName(unwrapped)
  if (!parts) return unwrapped
  const knownServer = KNOWN_CHERRY_SERVER_ID_ALIASES.get(parts.serverPart)
  const target = knownServer
    ? CANONICAL_TARGET_BY_LEGACY_KEY.get(`${knownServer}/${parts.toolPart}`)
    : CANONICAL_TARGET_BY_LEGACY_CAMEL.get(`${parts.serverPart}/${parts.toolPart}`)
  if (target) return buildRawMcpToolName(target.server, target.tool)
  const activeServer = knownServer
    ? ACTIVE_CHERRY_SERVER_ID_ALIASES.get(parts.serverPart)
    : ACTIVE_CAMEL_ALIASES.get(parts.serverPart)
  if (activeServer && parts.serverPart === activeServer.replaceAll('-', '_')) {
    return buildRawMcpToolName(activeServer, parts.toolPart)
  }
  return unwrapped
}

// Only the Agent switch groups knowledge reads. Plugin tool switches remain independent.
const knowledgeReads = new Set(['kb_search', 'kb_read', 'kb_list'])

export function isAgentMcpToolDisabled(
  rawName: string,
  disabled: ReadonlySet<string> | readonly string[],
  serverKey?: string
) {
  if (!('has' in disabled ? disabled.size : disabled.length)) return false
  const has = (name: string) => ('has' in disabled ? disabled.has(name) : disabled.includes(name))
  const unwrapped = serverKey ? rawName : unwrapCherryGatewayToolName(rawName)
  if (!unwrapped.startsWith('mcp__')) return false
  if (has(rawName) || has('mcp__*')) return true
  if (unwrapped !== rawName && has(unwrapped)) return true
  // External tool names may themselves contain '__'. Prefer the server bound by the adapter.
  const parts = serverKey
    ? { serverPart: serverKey, toolPart: unwrapped.slice(buildRawMcpToolName(serverKey, '').length) }
    : parseFunctionCallToolName(unwrapped)
  if (!parts) return false
  const { serverPart: server, toolPart: tool } = parts
  const blocked = (id: string) => has('mcp__' + id) || has('mcp__' + id + '__*')
  // Only Cherry owns the hyphen/underscore and legacy domain aliases. External IDs can differ by punctuation.
  const known = KNOWN_CHERRY_SERVER_ID_ALIASES.get(server)
  if (!known) return blocked(server)
  const legacyTarget = CANONICAL_TARGET_BY_LEGACY_KEY.get(`${known}/${tool}`)
  const canonical = ACTIVE_CHERRY_SERVER_ID_ALIASES.get(server) ?? legacyTarget?.server
  const canonicalTool = legacyTarget?.tool ?? tool
  const candidateServers: readonly KnownCherryMcpServerId[] = canonical
    ? [
        ...new Set<KnownCherryMcpServerId>([
          canonical,
          known,
          ...(LEGACY_SERVERS_FOR_TOOL[`${canonical}/${canonicalTool}`] ?? [])
        ])
      ]
    : [known]
  const matches = (id: string, name: string) => {
    const pi = id.replaceAll('-', '_')
    return (
      has(buildRawMcpToolName(id, name)) ||
      has(buildRawMcpToolName(pi, name)) ||
      has(buildFunctionCallToolName(id, name))
    )
  }
  const serverBlocked = candidateServers.some((id) => {
    const pi = id.replaceAll('-', '_')
    return blocked(toCamelCase(id)) || blocked(pi) || blocked(id) || matches(id, canonicalTool)
  })
  if (serverBlocked) return true
  return (
    canonical === CHERRY_MCP_SERVER.KNOWLEDGE &&
    knowledgeReads.has(canonicalTool) &&
    (matches(CHERRY_MCP_SERVER.KNOWLEDGE, 'kb_search') || matches(LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS, 'kb_search'))
  )
}

/** Strip Cherry built-in MCP (active, legacy, or gateway) / `builtin_` prefixes so built-in tools match across runtimes. */
export function stripCherryBuiltinPrefixes(toolName: string): string {
  return unwrapCherryGatewayToolName(toolName)
    .replace(KNOWN_PREFIX_PATTERN, '')
    .replace(/^builtin_/, '')
}

/** Canonical `customType` discriminators emitted by `projectBuiltinToolCall` for Cherry-specific tools. */
export const CHERRY_CUSTOM_TOOL_TYPE = {
  AUTOMATION_REPL: 'cherry:automation_repl',
  META: 'cherry:meta',
  KB_SEARCH: 'cherry:kb_search',
  GENERATE_IMAGE: 'cherry:generate_image',
  TO_MARKDOWN: 'cherry:to_markdown',
  REPORT_ARTIFACTS: 'cherry:report_artifacts',
  SESSION_CREATE: 'cherry:session_create',
  SESSION_SEND: 'cherry:session_send'
} as const

export type CherryCustomToolType = (typeof CHERRY_CUSTOM_TOOL_TYPE)[keyof typeof CHERRY_CUSTOM_TOOL_TYPE]

/** Meta-tool names used by deferred-tool search / inspect / invoke / codemode dispatchers. */
export const META_TOOL_NAMES = ['tool_search', 'tool_inspect', 'tool_invoke', 'tool_exec', 'codemode'] as const
export type MetaToolName = (typeof META_TOOL_NAMES)[number]
const META_TOOL_NAME_SET = new Set<string>(META_TOOL_NAMES)

export function isMetaToolName(name: string): name is MetaToolName {
  return META_TOOL_NAME_SET.has(name)
}

const AUTOMATION_EXECUTE_NAMES = new Set(['automation_repl', 'mcp__automation__js'])
const AUTOMATION_RESET_NAMES = new Set(['automation_repl_reset', 'mcp__automation__reset'])

/** Identify built-in JS automation REPL execute/reset tool names across AI-SDK and MCP transports. */
export function getAutomationReplToolKind(
  wireName: string,
  serverId?: string,
  mcpToolName?: string
): 'execute' | 'reset' | undefined {
  const unwrapped = unwrapCherryGatewayToolName(wireName)
  if (AUTOMATION_EXECUTE_NAMES.has(unwrapped)) return 'execute'
  if (AUTOMATION_RESET_NAMES.has(unwrapped)) return 'reset'
  if (mcpToolName) {
    if (AUTOMATION_EXECUTE_NAMES.has(mcpToolName)) return 'execute'
    if (AUTOMATION_RESET_NAMES.has(mcpToolName)) return 'reset'
  }
  if (normalizeCherryMcpServerId(serverId) === CHERRY_MCP_SERVER.AUTOMATION) {
    if (mcpToolName === 'js') return 'execute'
    if (mcpToolName === 'reset') return 'reset'
  }
  return undefined
}

/** Claude Code built-in tool names that mutate files on disk. */
const FILE_MUTATION_TOOL_NAMES = new Set<string>(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

export function isFileMutationToolName(name: string | undefined): boolean {
  return typeof name === 'string' && FILE_MUTATION_TOOL_NAMES.has(name)
}

/** Built-in subagent launcher tool names across Claude Code versions. */
const SUBAGENT_TOOL_NAMES = new Set<string>(['Agent', 'Task'])

export function isSubagentToolName(name: string | undefined): boolean {
  return typeof name === 'string' && SUBAGENT_TOOL_NAMES.has(name)
}
