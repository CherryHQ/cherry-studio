import { buildFunctionCallToolName, parseFunctionCallToolName, toCamelCase } from './mcpToolName'

/**
 * Single source of truth for Cherry-owned tool and built-in MCP server identities
 * shared across main approval policies, runtime tool projectors, and renderer routing.
 */

/** Cherry-owned MCP servers. Which of them a session mounts depends on the runtime. */
export const CHERRY_MCP_SERVER = {
  CHERRY_TOOLS: 'cherry-tools',
  BROWSER: 'browser',
  COMPUTER: 'computer',
  AUTOMATION: 'automation',
  AGENT_MEMORY: 'agent-memory',
  SKILLS: 'skills',
  MCP_MANAGER: 'mcp-manager',
  ASSISTANT: 'assistant',
  ASSISTANT_FILES: 'assistant-files',
  DOCTOR: 'doctor'
} as const

export type CherryMcpServerId = (typeof CHERRY_MCP_SERVER)[keyof typeof CHERRY_MCP_SERVER]

const CHERRY_SERVER_ID_ALIASES = new Map<string, CherryMcpServerId>(
  Object.values(CHERRY_MCP_SERVER).flatMap((id) => {
    const underscoreVariant = id.replaceAll('-', '_')
    return underscoreVariant === id
      ? [[id, id] as const]
      : ([
          [id, id],
          [underscoreVariant, id]
        ] as const)
  })
)

export function isCherryMcpServer(serverId: string): boolean {
  return CHERRY_SERVER_ID_ALIASES.has(serverId)
}

export function builtinToolLabelKey(name: string): string {
  return `agent.tools.builtin.${name}.label`
}

/** Normalize Pi's underscore-sanitized Cherry MCP server IDs (e.g. `cherry_tools`) back to hyphenated IDs. */
export function normalizeCherryMcpServerId(serverId: string | undefined): string | undefined {
  if (serverId === undefined) return undefined
  return CHERRY_SERVER_ID_ALIASES.get(serverId) ?? serverId
}

/** Build the Claude Code / ACP legacy `mcp__<server>__<tool>` wire name without camelCase mangling. */
export function buildRawMcpToolName(serverName: string, toolName: string): string {
  return `mcp__${serverName}__${toolName}`
}

/** Build the runtime MCP wire name for a tool hosted on the built-in `cherry-tools` server. */
export function buildCherryBuiltinMcpToolName(toolName: string): string {
  return buildRawMcpToolName(CHERRY_MCP_SERVER.CHERRY_TOOLS, toolName)
}

// Only the Agent switch groups knowledge reads. Plugin tool switches remain independent.
const knowledgeReads = new Set(['kb_search', 'kb_read', 'kb_list'])

export function isAgentMcpToolDisabled(
  rawName: string,
  disabled: ReadonlySet<string> | readonly string[],
  serverKey?: string
) {
  if (!rawName.startsWith('mcp__') || !('has' in disabled ? disabled.size : disabled.length)) return false
  const has = (name: string) => ('has' in disabled ? disabled.has(name) : disabled.includes(name))
  if (has(rawName) || has('mcp__*')) return true
  // External tool names may themselves contain '__'. Prefer the server bound by the adapter.
  const parts = serverKey
    ? { serverPart: serverKey, toolPart: rawName.slice(buildRawMcpToolName(serverKey, '').length) }
    : parseFunctionCallToolName(rawName)
  if (!parts) return false
  const { serverPart: server, toolPart: tool } = parts
  const blocked = (id: string) => has('mcp__' + id) || has('mcp__' + id + '__*')
  // Only Cherry owns the hyphen/underscore aliases. External IDs can differ by punctuation.
  const canonical = CHERRY_SERVER_ID_ALIASES.get(server)
  if (!canonical) return blocked(server)
  const pi = canonical.replaceAll('-', '_')
  const matches = (name: string) =>
    has(buildRawMcpToolName(canonical, name)) ||
    has(buildRawMcpToolName(pi, name)) ||
    has(buildFunctionCallToolName(canonical, name))
  return (
    blocked(toCamelCase(canonical)) ||
    blocked(pi) ||
    blocked(canonical) ||
    matches(tool) ||
    (canonical === CHERRY_MCP_SERVER.CHERRY_TOOLS && knowledgeReads.has(tool) && matches('kb_search'))
  )
}

/** Strip Cherry built-in MCP / `builtin_` prefixes so built-in tools match across runtimes. */
export function stripCherryBuiltinPrefixes(toolName: string): string {
  return toolName
    .replace(/^mcp__cherry-tools__/, '')
    .replace(/^mcp__cherry_tools__/, '')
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
  if (AUTOMATION_EXECUTE_NAMES.has(wireName)) return 'execute'
  if (AUTOMATION_RESET_NAMES.has(wireName)) return 'reset'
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
