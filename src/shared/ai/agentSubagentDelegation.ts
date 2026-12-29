import * as z from 'zod'

import { UniqueModelIdSchema } from '@shared/data/types/model'
import { ReasoningEffortOptionSchema } from '@shared/types/aiSdk'

import { LocalAgentModelSelectionSchema } from './localAgent'

export const LOCAL_AGENT_SUBAGENT_SERVER_NAME = 'cherry-subagents'

export type LocalSubagentToolName =
  | 'agent_list'
  | 'agent_delegate'
  | 'delegation_cancel'
  | 'delegation_respond_approval'

const LOCAL_SUBAGENT_TOOL_NAME_PATTERN =
  /^(?:mcp__)?(?:mcp_)?cherry[-_]subagents(?:_[0-9a-f]{12})?(?:__|\s*:\s*|\/|-|_|\.)(agent_list|agent_delegate|delegation_cancel|delegation_respond_approval)$/i
const LOCAL_SUBAGENT_SERVER_NAME_PATTERN = /^cherry[-_]subagents(?:_[0-9a-f]{12})?$/i
const LAZY_MCP_TOOL_WRAPPER_NAMES = new Set(['call_mcp_tool', 'callmcptool', 'mcp_call_tool'])
const DEFER_EXECUTE_WRAPPER_NAMES = new Set(['deferexecutetool', 'defer_execute_tool'])
const LOCAL_SUBAGENT_TOOL_NAMES = new Set<LocalSubagentToolName>([
  'agent_list',
  'agent_delegate',
  'delegation_cancel',
  'delegation_respond_approval'
])

function matchBareLocalSubagentToolName(toolName: string): LocalSubagentToolName | undefined {
  const normalized = toolName.trim().toLowerCase() as LocalSubagentToolName
  return LOCAL_SUBAGENT_TOOL_NAMES.has(normalized) ? normalized : undefined
}

function matchDirectLocalSubagentToolName(toolName: string): LocalSubagentToolName | undefined {
  const match = LOCAL_SUBAGENT_TOOL_NAME_PATTERN.exec(toolName.trim())
  return match?.[1]?.toLowerCase() as LocalSubagentToolName | undefined
}

function readStringField(input: unknown, keys: readonly string[]): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return undefined
}

export interface UnwrappedAcpMcpWrapperTarget {
  kind: 'lazy-mcp' | 'defer-execute'
  serverName?: string
  toolName?: string
}

/** Extract the inner MCP target from generic ACP wrapper tools (`call_mcp_tool`, `DeferExecuteTool`). */
export function unwrapAcpMcpWrapperTarget(
  toolName: string | undefined,
  rawInput?: unknown
): UnwrappedAcpMcpWrapperTarget | undefined {
  const normalized = toolName?.trim().toLowerCase()
  if (!normalized) return undefined
  if (LAZY_MCP_TOOL_WRAPPER_NAMES.has(normalized)) {
    const serverName = readStringField(rawInput, ['ServerName', 'serverName', 'server_name'])?.trim()
    const innerToolName = readStringField(rawInput, ['ToolName', 'toolName', 'tool_name'])?.trim()
    return {
      kind: 'lazy-mcp',
      ...(serverName ? { serverName } : {}),
      ...(innerToolName ? { toolName: innerToolName } : {})
    }
  }
  if (DEFER_EXECUTE_WRAPPER_NAMES.has(normalized)) {
    const innerToolName = readStringField(rawInput, ['toolName', 'ToolName', 'tool_name'])?.trim()
    return {
      kind: 'defer-execute',
      ...(innerToolName ? { toolName: innerToolName } : {})
    }
  }
  return undefined
}

function matchLazyMcpSubagentTool(rawInput: unknown): LocalSubagentToolName | undefined {
  const unwrapped = unwrapAcpMcpWrapperTarget('call_mcp_tool', rawInput)
  if (!unwrapped?.serverName || !unwrapped.toolName || !LOCAL_SUBAGENT_SERVER_NAME_PATTERN.test(unwrapped.serverName)) {
    return undefined
  }
  return matchBareLocalSubagentToolName(unwrapped.toolName) ?? matchDirectLocalSubagentToolName(unwrapped.toolName)
}

/** Recognize `cherry-subagents` MCP tool names across ACP, Codex, Claude Code, and Cursor wire formats. */
export function matchLocalSubagentToolName(
  toolName: string | undefined,
  rawInput?: unknown
): LocalSubagentToolName | undefined {
  if (!toolName) return undefined
  const direct = matchDirectLocalSubagentToolName(toolName)
  if (direct) return direct
  // Antigravity can route eager MCP tools through its generic lazy wrapper even after opting in.
  if (LAZY_MCP_TOOL_WRAPPER_NAMES.has(toolName.trim().toLowerCase())) return matchLazyMcpSubagentTool(rawInput)
  return undefined
}

export const AgentSubagentMemberSchema = z.strictObject({
  agentId: z.string().min(1),
  role: z.string().trim().max(200).optional(),
  model: UniqueModelIdSchema.optional(),
  localModel: LocalAgentModelSelectionSchema.optional(),
  reasoningEffort: ReasoningEffortOptionSchema.optional()
})
export type AgentSubagentMember = z.infer<typeof AgentSubagentMemberSchema>

export const AgentSubagentDelegationSchema = z.strictObject({
  members: z.array(AgentSubagentMemberSchema),
  defaultAgentId: z.string().min(1).optional()
})
export type AgentSubagentDelegation = z.infer<typeof AgentSubagentDelegationSchema>

/**
 * Normalize subagent delegation configuration by deduplicating members, dropping
 * self-references, trimming empty roles, and clearing an orphaned default target.
 */
export function normalizeSubagentDelegation(
  input: AgentSubagentDelegation | null | undefined,
  excludeAgentId?: string
): AgentSubagentDelegation | undefined {
  if (!input) return undefined
  const seen = new Set<string>()
  const members: AgentSubagentMember[] = []
  for (const member of input.members) {
    const agentId = member.agentId.trim()
    if (!agentId || agentId === excludeAgentId || seen.has(agentId)) continue
    seen.add(agentId)
    const role = member.role?.trim()
    const localModel = member.localModel && member.localModel.kind !== 'native-default' ? member.localModel : undefined
    const reasoningEffort =
      member.reasoningEffort && member.reasoningEffort !== 'default' ? member.reasoningEffort : undefined
    members.push({
      agentId,
      ...(role ? { role } : {}),
      ...(member.model ? { model: member.model } : {}),
      ...(localModel ? { localModel } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {})
    })
  }
  if (members.length === 0) return undefined
  const defaultAgentId =
    input.defaultAgentId && members.some((member) => member.agentId === input.defaultAgentId)
      ? input.defaultAgentId
      : undefined
  return defaultAgentId ? { members, defaultAgentId } : { members }
}

/** Compare two subagent delegation configs after canonical normalization. */
export function subagentDelegationEquals(
  a: AgentSubagentDelegation | null | undefined,
  b: AgentSubagentDelegation | null | undefined,
  excludeAgentId?: string
): boolean {
  const normA = normalizeSubagentDelegation(a, excludeAgentId)
  const normB = normalizeSubagentDelegation(b, excludeAgentId)
  if (!normA && !normB) return true
  if (!normA || !normB) return false
  if (normA.defaultAgentId !== normB.defaultAgentId) return false
  if (normA.members.length !== normB.members.length) return false
  return normA.members.every((member, index) => {
    const other = normB.members[index]
    return (
      member.agentId === other.agentId &&
      member.role === other.role &&
      member.model === other.model &&
      member.reasoningEffort === other.reasoningEffort &&
      member.localModel?.kind === other.localModel?.kind &&
      (member.localModel?.kind === 'native-default' ||
        other.localModel?.kind === 'native-default' ||
        member.localModel?.modelId === other.localModel?.modelId)
    )
  })
}
