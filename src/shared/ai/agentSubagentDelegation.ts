import * as z from 'zod'

import { UniqueModelIdSchema } from '@shared/data/types/model'
import { ReasoningEffortOptionSchema } from '@shared/types/aiSdk'

import { LocalAgentModelSelectionSchema } from './localAgent'

export const LOCAL_AGENT_SUBAGENT_SERVER_NAME = 'cherry-subagents'
export const MAX_CONSECUTIVE_DELEGATION_ROUNDS = 5

export type LocalSubagentToolName =
  | 'agent_list'
  | 'agent_delegate'
  | 'delegation_cancel'
  | 'delegation_respond_approval'

export const LOCAL_AGENT_SUBAGENT_AUTO_APPROVED_TOOLS: readonly LocalSubagentToolName[] = [
  'agent_list',
  'delegation_cancel',
  'delegation_respond_approval'
]

const LOCAL_SUBAGENT_TOOL_NAME_PATTERN =
  /^(?:mcp__)?(?:mcp_)?cherry[-_]subagents(?:__|\s*:\s*|\/|-|_|\.)(agent_list|agent_delegate|delegation_cancel|delegation_respond_approval)$/i

/** Recognize `cherry-subagents` MCP tool names across ACP, Codex, Claude Code, and Cursor wire formats. */
export function matchLocalSubagentToolName(toolName: string | undefined): LocalSubagentToolName | undefined {
  if (!toolName) return undefined
  const match = LOCAL_SUBAGENT_TOOL_NAME_PATTERN.exec(toolName.trim())
  return match?.[1]?.toLowerCase() as LocalSubagentToolName | undefined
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
  members: z.array(AgentSubagentMemberSchema).default([]),
  defaultAgentId: z.string().min(1).optional()
})
export type AgentSubagentDelegation = z.infer<typeof AgentSubagentDelegationSchema>

export interface ResolvedSubagentMember {
  id: string
  name: string
  type: string
  role?: string
  isDefault: boolean
}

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
  b: AgentSubagentDelegation | null | undefined
): boolean {
  const normA = normalizeSubagentDelegation(a)
  const normB = normalizeSubagentDelegation(b)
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

/** Build a concise, runtime-agnostic prompt block describing configured subagents. */
export function buildSubagentRosterPrompt(resolvedMembers: readonly ResolvedSubagentMember[]): string {
  if (resolvedMembers.length === 0) return ''
  const lines = resolvedMembers.map((member) => {
    const tags = [member.type, member.isDefault ? 'default' : undefined].filter(Boolean).join(', ')
    const rolePart = member.role ? ` — ${member.role}` : ''
    return `- ${member.name} (target_agent_id: "${member.id}", ${tags})${rolePart}`
  })
  return [
    '## Delegated Subagents',
    'The user has explicitly configured the following external Cherry subagent(s) for this session.',
    'Whenever the user asks to use/launch a subagent or delegate a subtask (including follow-ups such as "再来一次" / "do it again"), ALWAYS prefer calling `agent_delegate` (and cancel with `delegation_cancel`) over your own built-in subagent/task tool (such as `invoke_subagent`, `Agent`, `task`, or `spawn_agent`), unless the user explicitly asks to use your built-in subagent.',
    'Each subagent runs in its own isolated session with its own configured model, credentials, and quota, and delivers its final result back to you asynchronously when finished.',
    'Available subagents:',
    ...lines,
    'When delegating, pass `target_agent_id` (or omit it when a default subagent is marked above or only one subagent is listed), a concise `title` summarizing the subagent role or task purpose (<= 12 Chinese chars or 2-6 words), and a clear self-contained task `message`.',
    'If a subagent result fails your acceptance criteria, you may reject it concisely, explain what needs fixing, and delegate a focused revision round rather than accepting incomplete work.',
    'When a subagent pauses for tool permission review, call `delegation_respond_approval` with `decision`: `"approve"` when safe and within your plan, `"deny"` when unsafe or out of scope, or `"ask_user"` only for high-risk actions genuinely needing human confirmation.',
    'After dispatching, keep your interim reply to at most one short, natural sentence (e.g. "已交给 <子代理名> 处理，稍等结果。" / "Handed this off to <name>.") and wait for the completion reply instead of polling.',
    "Never expose internal plumbing to the user: do NOT mention tool or server names (`cherry-subagents`, `agent_delegate`), raw IDs (`target_agent_id`, `sessionId`, `requestId`, `deliveryId`), or protocol status strings (`accepted`, `outcome: success`). The user only sees a compact clickable subagent status chip in the main chat (not the subagent's full reply text), so when the subagent completes, always include the subagent's key output/answer directly in your final response."
  ].join('\n')
}
