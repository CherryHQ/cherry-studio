import type {
  CallToolResult,
  ElicitRequest,
  ElicitResult,
  InputRequiredResult,
  Tool
} from '@modelcontextprotocol/server'

import type { AttachedLocalSkillDescriptor } from '@main/ai/mcp/servers/localAgentSkillsServer'
import type { LocalLeasedMcpTarget } from '@main/ai/toolApproval/mcpApproval'
import type { ToolGuardInteractionState } from '@main/ai/toolApproval/toolGuards'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import type { GatewayClientCapabilityTier } from './metaTools'

export const CHERRY_GATEWAY_SERVER_NAME = 'cherry_studio'

export interface GatewayToolDisplayInfo {
  readonly canonicalKey: string
  readonly wireName: string
  readonly serverName?: string
  readonly toolName?: string
  readonly displayName?: string
  readonly providerId: string
}

export interface GatewayToolDescriptor {
  /** Gateway-internal canonical key, e.g. `knowledge/kb_search`, `automation/js`, `ext:<serverId>/<tool>`. */
  readonly canonicalKey: string
  /** Namespace prefix exposed inside the gateway server (`knowledge`, `automation`, `skills`, `ext_<slug>`). */
  readonly wirePrefix: string
  /** Original upstream tool name (before prefixing/truncation). */
  readonly rawToolName: string
  /** Original server name for readable UI/approval display. */
  readonly serverDisplayName?: string
  /** Optional friendly tool title/name preserved when truncated. */
  readonly displayName?: string
  /** Approval target consumed by `approveLocalLeasedMcpTool`. */
  readonly target: LocalLeasedMcpTarget
  /** Full MCP tool definition (without gateway-prefixed name; mapper assigns `wireName`). */
  readonly tool: Tool
  /** Owning capability provider identifier. */
  readonly providerId: string
}

export interface GatewayMappedTool {
  readonly wireName: string
  readonly descriptor: GatewayToolDescriptor
}

export interface GatewayEvalContext {
  readonly sessionId: string
  readonly agentId: string
  readonly headless: boolean
  readonly disabledTools: readonly string[]
}

export interface GatewayCallContext extends GatewayEvalContext {
  readonly signal: AbortSignal
  readonly interaction: () => ToolGuardInteractionState
  readonly permissionMode: () => AgentPermissionMode | undefined
  readonly onProgress?: (progress: { progress: number; total?: number; message?: string }) => Promise<void> | void
  /** Opaque provider-owned binding captured in `prepareCall` before approval. */
  readonly binding?: unknown
  /** Legacy bidirectional elicitation callback bound to the active MCP session. */
  readonly elicitInput?: (serverName: string, request: ElicitRequest, signal: AbortSignal) => Promise<ElicitResult>
  /** Explicit legacy elicitation modes advertised by the connected MCP client. */
  readonly elicitCapabilities?: {
    readonly form?: Record<string, unknown>
    readonly url?: Record<string, unknown>
  }
  /** Modern multi-round-trip input continuation fields forwarded from `tools/call`. */
  readonly inputResponses?: Record<string, unknown>
  readonly requestState?: string
  readonly clientCapabilities?: Record<string, unknown>
  readonly callerKey?: string
  /** Pause an outer wait timer (e.g. codemode idle timer) during interactive desktop prompts; returns a resume callback. */
  readonly onExternalWait?: () => () => void
}

export type GatewayPreparedCall =
  | {
      readonly verifyBinding?: () => { readonly valid: boolean; readonly reason?: string }
      readonly bindingSignal?: AbortSignal
      readonly binding?: unknown
    }
  | { readonly error: string }

export interface GatewayInstructionSection {
  readonly label: string
  readonly text: string
}

export interface SessionMcpCapabilityProvider {
  readonly id: string
  /** Return `true` when this provider may expose tools (even if an external catalog is still warming). */
  hasPotentialTools?(): boolean
  listTools(ctx: GatewayEvalContext): Promise<readonly GatewayToolDescriptor[]>
  /** Optional guidance excerpts aggregated into the outer `cherry_studio` `initialize.instructions`. */
  getInstructions?(
    ctx: GatewayEvalContext
  ): Promise<readonly GatewayInstructionSection[] | undefined> | readonly GatewayInstructionSection[] | undefined
  /** Capture live server/mount identity before approval so consent stays bound to the original target. */
  prepareCall?(
    descriptor: GatewayToolDescriptor,
    args: Record<string, unknown>,
    ctx: GatewayEvalContext
  ): GatewayPreparedCall
  callTool(
    descriptor: GatewayToolDescriptor,
    args: Record<string, unknown>,
    ctx: GatewayCallContext
  ): Promise<CallToolResult | InputRequiredResult>
  /** Subscribe to underlying catalog/config changes so the gateway can emit `notifications/tools/list_changed`. */
  subscribeChanges?(onChanged: () => void): () => void
  dispose?(): Promise<void> | void
}

export interface IssueSessionMcpGatewayInput {
  readonly sessionId: string
  readonly agentId: string
  readonly headless: boolean
  readonly signal: AbortSignal
  readonly permissionMode?: () => AgentPermissionMode | undefined
  readonly turnSignal?: () => AbortSignal
  readonly selectedKnowledgeBaseIds?: readonly string[]
  /** Live accessor for the admitted turn's ephemeral KB selection (overrides initial snapshot). */
  readonly getSelectedKnowledgeBaseIds?: () => readonly string[]
  readonly isBrowserAllowed?: () => boolean
  readonly isBrowserReadOnly?: () => boolean
  readonly isComputerAllowed?: () => boolean
  readonly includeRedaction?: boolean
  readonly attachedSkills?: readonly AttachedLocalSkillDescriptor[]
  readonly getAttachedSkills?: () => readonly AttachedLocalSkillDescriptor[]
  readonly includeSkillBridge?: boolean
  /** Optional wire server name override (e.g. ACP `unique-session-mcp` suffix) for wire name length budgeting. */
  readonly wireServerName?: string
  /** Tool exposition tier controlling whether large catalogs fold behind `tool_search` / `tool_invoke`. */
  readonly capabilityTier?: GatewayClientCapabilityTier
  /** Threshold above which `on-demand` tier folds tools into meta-tools (defaults to 10). */
  readonly metaToolThreshold?: number
  /** Optional override used in tests or custom callers to supply providers directly. */
  readonly providers?: readonly SessionMcpCapabilityProvider[]
  /** When provided, skip re-evaluating capabilities if the caller already checked emptiness. */
  readonly forceCreate?: boolean
}

export interface SessionMcpGatewayLease {
  readonly serverName: typeof CHERRY_GATEWAY_SERVER_NAME
  readonly leaseId: string
  readonly url: string
  readonly token: string
  readonly headers: Readonly<Record<string, string>>
  /** List wire tool names exposed right now so Codex can delegate approval to Cherry's single gate. */
  listApprovedToolNames(): Promise<readonly string[]>
  /** Resolve original display metadata for a mapped gateway wire tool name. */
  resolveToolDisplayInfo(wireName: string): GatewayToolDisplayInfo | undefined
  /** Whether at least one client holds an active `GET` SSE or modern `subscriptions/listen` stream. */
  hasActiveSseSubscriber(): boolean
  /** Re-evaluate provider catalogs and push `notifications/tools/list_changed` to active sessions. */
  notifyToolsChanged(): Promise<void>
  /** Update the admitted turn's ephemeral KB selection and notify clients when the scope changes. */
  updateSelectedKnowledgeBaseIds?(ids: readonly string[]): Promise<void>
  /** Revoke the scoped credential, close transports/SSE streams, and dispose all providers. */
  dispose(): Promise<void>
}
