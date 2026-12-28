import type { Options } from '@anthropic-ai/claude-agent-sdk'

import type { ClaudeAgentToolPolicySnapshot } from '@main/ai/tools/adapters/claudeCode/agentTools'
import { type McpConnector } from '@shared/ai/tools/mcpConnector'

import type { AgentRuntimeToolApprovalRequest } from '../types'

export type McpToolDisplayMetadata = {
  title?: string
  type: 'mcp'
  connector?: McpConnector
  serverId: string
  serverName: string
  name: string
  description?: string
}

export type {
  AgentMcpServerSpec,
  CanUseTool,
  McpServerConfig,
  Options,
  PermissionMode,
  SandboxSettings,
  SdkBeta,
  SdkPluginConfig,
  SpawnedProcess,
  SpawnOptions,
  ThinkingConfig
} from '@anthropic-ai/claude-agent-sdk'

/**
 * Session-level settings for the Claude Code SDK. Derived from the Agent
 * SDK's `Options`; `model` / `abortController` / `prompt` / `outputFormat`
 * are managed by the language model internally.
 */
export type ClaudeCodeSettings = Omit<Options, 'model' | 'abortController' | 'prompt' | 'outputFormat'> & {
  /** Skill names enabled for this session; SDK Options.skills is not a path list. */
  skills?: string[]
  /**
   * Per-stream holder for the controller's `enqueue` binding. `canUseTool`
   * calls `emit` to inject a `tool-approval-request` part into the live
   * stream; `dispose` is the session-scoped cleanup fired in `finally`.
   */
  approvalEmitter?: ToolApprovalEmitterHolder
  /**
   * Session-scoped key used by ClaudeCodeWarmQueryManager. This is not passed
   * to the Claude Agent SDK; it only controls warm query lookup in Main.
   */
  warmQueryKey?: string
  /**
   * Live policy resolver snapshot used by runtime policy updates. This is
   * internal to Cherry and not passed to the Claude Agent SDK.
   */
  toolPolicySnapshot?: ClaudeAgentToolPolicySnapshot
  /**
   * Optional startup initialize timeout for SDK warm queries. Not passed to
   * normal query options.
   */
  warmQueryInitializeTimeoutMs?: number
  /** Display-only metadata for Claude Code MCP tool names. Not passed to the SDK. */
  mcpToolMetadata?: Record<string, McpToolDisplayMetadata>
  /** Whether the session mounts `files/read_file` for attachment reads. Not passed to the SDK. */
  assistantFileToolsEnabled?: boolean
}

export type ToolApprovalEmitterHolder = {
  /** Bound for the connection lifetime; the host decides whether to stream or persist the request. */
  emit?: (request: AgentRuntimeToolApprovalRequest) => void
  /** Replaces a streamed tool call's raw input with the SDK-normalized input before approval. */
  emitInput?: (request: Pick<AgentRuntimeToolApprovalRequest, 'toolCallId' | 'toolName' | 'input'>) => void
  /** Resolves a Claude subagent's native agentId to its spawning Agent toolCallId for card attribution. */
  resolveParentToolCallId?: (agentId: string) => string | undefined
  /** Session-scoped cleanup (e.g. `toolApprovalRegistry.abort(sessionId)`). */
  dispose?: () => void
}
