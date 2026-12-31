import { createHash } from 'node:crypto'

import { application } from '@application'
import { FallbackSystemPromptTracker } from '@cherrystudio/agent-runtime/stdio'
import { agentService } from '@data/services/AgentService'
import { agentDataDirectoryPath } from '@main/ai/agents/agentDataDirectory'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { PromptBuilder } from '@main/ai/agents/prompt/promptContext'
import type { IssueSessionMcpGatewayInput, SessionMcpGatewayLease } from '@main/ai/mcp/gateway/types'
import type { AttachedLocalSkillDescriptor } from '@main/ai/mcp/servers/localAgentSkillsServer'
import { BaseService } from '@main/core/lifecycle'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { COMPUTER_USE_TOOL_GROUP } from '@shared/ai/computerUseTools'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import { buildLocalAgentSkillPromptAppendix, expandCustomLocalSkillPrompt } from './localAgentSkillMount'

function normalizeKnowledgeBaseIds(ids?: readonly string[]): readonly string[] {
  if (!ids?.length) return []
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))].sort()
}

function hasKnowledgeAccess(agentId: string, selectedIds: readonly string[]): boolean {
  if (selectedIds.length > 0) return true
  const agent = agentService.getAgent(agentId)
  if (!agent) return false
  return resolveAgentCapabilities(agent).allKnowledgeBases || (agent.knowledgeBaseIds?.length ?? 0) > 0
}

export function isSessionMcpGatewayAvailable(): boolean {
  const apiGateway = application.getExisting('ApiGatewayService')
  return Boolean(
    apiGateway &&
    typeof apiGateway.issueSessionMcpGateway === 'function' &&
    (!(apiGateway instanceof BaseService) || apiGateway.isReady)
  )
}

export function isHostBrowserControlAllowed(agentId?: string): boolean {
  if (!application.getExisting('PreferenceService')?.get('app.browser.agent_control.enabled')) return false
  if (!agentId) return true
  try {
    return !agentService.getAgent(agentId)?.disabledTools?.includes(BROWSER_TOOL_GROUP)
  } catch {
    return true
  }
}

export function isHostComputerUseAllowed(agentId?: string): boolean {
  if (!application.getExisting('PreferenceService')?.get('app.computer_use.agent_control.enabled')) return false
  if (!agentId) return true
  try {
    return !agentService.getAgent(agentId)?.disabledTools?.includes(COMPUTER_USE_TOOL_GROUP)
  } catch {
    return true
  }
}

export function isHostBrowserControlReadOnly(permissionMode: AgentPermissionMode | undefined): boolean {
  return permissionMode === 'plan'
}

/** Marker persisted when history reversion invalidates the tracked identity hash on an existing thread. */
export const IDENTITY_RESYNC_SENTINEL = '__resync__'

export interface TurnIdentityUpdate {
  readonly block: string
  readonly hash: string
  commit(): void
}

/**
 * Shared capability host owned by each local protocol connection (Claude Code, Codex, ACP, Cursor).
 * Acquires at most one single-entry `cherry_studio` Session MCP Gateway lease from `ApiGatewayService`,
 * handles skill prompt expansion consistently across `send` and `steer`, tracks live KB turn scope,
 * refreshes mutable `<agent_identity>` snapshots at fresh-turn boundaries, and tracks fallback prompts.
 */
export class LocalSessionCapabilityHost {
  private activeLease?: SessionMcpGatewayLease
  private attachedSkills?: readonly AttachedLocalSkillDescriptor[]
  private useSkillBridge = false
  private selectedKnowledgeBaseIds: readonly string[] = []
  private knowledgeToolsAdvertised = false
  private readonly identityPromptBuilder = new PromptBuilder()
  private identityAgentId?: string
  private deliveredIdentityHash?: string
  private hadDeliveredIdentity = false
  private onCommitIdentityHash?: (hash: string) => void
  private deliveredSkillsHash?: string
  private hadDeliveredSkills = false
  private onCommitSkillsHash?: (hash: string) => void
  readonly fallbackPrompt = new FallbackSystemPromptTracker()

  get lease(): SessionMcpGatewayLease | undefined {
    return this.activeLease
  }

  get hasGateway(): boolean {
    return this.activeLease !== undefined
  }

  get hasSkillBridge(): boolean {
    return this.useSkillBridge
  }

  get currentSelectedKnowledgeBaseIds(): readonly string[] {
    return this.selectedKnowledgeBaseIds
  }

  get currentDeliveredIdentityHash(): string | undefined {
    return this.deliveredIdentityHash
  }

  get currentDeliveredSkillsHash(): string | undefined {
    return this.deliveredSkillsHash
  }

  configureSkills(
    skills: readonly AttachedLocalSkillDescriptor[] | undefined,
    useSkillBridge: boolean,
    options?: { previousHash?: string; onCommitHash?: (hash: string) => void }
  ): void {
    this.attachedSkills = skills
    this.useSkillBridge = useSkillBridge
    if (options) {
      this.syncSkillsState(options.previousHash)
      this.onCommitSkillsHash = options.onCommitHash
    }
  }

  syncSkillsState(previousHash: string | undefined): void {
    this.deliveredSkillsHash = previousHash
    this.hadDeliveredSkills = Boolean(previousHash)
  }

  /**
   * Build a deduplicated `<attached_skills>` turn update decoupled from `systemPrompt` so hot
   * skill changes preserve the system prompt prefix cache and never force a CLI restart.
   */
  prepareTurnSkillsUpdate(): TurnIdentityUpdate | undefined {
    if (!this.useSkillBridge) return undefined
    const skills = this.attachedSkills ?? []
    const hasSkills = skills.length > 0
    if (!hasSkills && !this.hadDeliveredSkills) return undefined
    const block = hasSkills
      ? buildLocalAgentSkillPromptAppendix(skills)
      : '<attached_skills>\nNo Cherry Studio skills are currently attached to this agent.\n</attached_skills>'
    const hash = createHash('sha256').update(block).digest('base64url')
    if (hash === this.deliveredSkillsHash) return undefined
    return {
      block,
      hash,
      commit: () => {
        this.deliveredSkillsHash = hash
        this.hadDeliveredSkills = true
        this.onCommitSkillsHash?.(hash)
      }
    }
  }

  refreshSkills(skills: readonly AttachedLocalSkillDescriptor[]): void {
    this.attachedSkills = skills
  }

  configureIdentity(agentId: string, options?: { previousHash?: string; onCommitHash?: (hash: string) => void }): void {
    this.identityAgentId = agentId
    this.syncIdentityState(options?.previousHash)
    this.onCommitIdentityHash = options?.onCommitHash
  }

  /** Reset or restore identity delivery state when the native thread/context changes (e.g. `/clear`). */
  syncIdentityState(previousHash: string | undefined): void {
    this.deliveredIdentityHash = previousHash
    this.hadDeliveredIdentity = Boolean(previousHash)
  }

  /**
   * Load the latest `<agent_identity>` snapshot for a fresh turn (F4).
   * Skips unchanged snapshots and stays silent when no persona/memory file has ever been delivered.
   */
  async prepareTurnIdentityUpdate(): Promise<TurnIdentityUpdate | undefined> {
    if (!this.identityAgentId) return undefined
    let dataRoot: string
    try {
      dataRoot = application.getPath('feature.agents.data')
    } catch {
      return undefined
    }
    let result: Awaited<ReturnType<PromptBuilder['buildMemoriesContext']>>
    try {
      const agentDataPath = agentDataDirectoryPath(dataRoot, this.identityAgentId)
      result = await this.identityPromptBuilder.buildMemoriesContext(agentDataPath)
    } catch {
      return undefined
    }
    const hasContent = result.resources.length > 0
    if (!hasContent && !this.hadDeliveredIdentity) return undefined
    const block = `<agent_identity>\n${result.text}\n</agent_identity>`
    const hash = createHash('sha256').update(block).digest('base64url')
    if (hash === this.deliveredIdentityHash) return undefined
    return {
      block,
      hash,
      commit: () => {
        this.deliveredIdentityHash = hash
        this.hadDeliveredIdentity = true
        this.onCommitIdentityHash?.(hash)
      }
    }
  }

  async acquireGateway(input: IssueSessionMcpGatewayInput): Promise<SessionMcpGatewayLease | undefined> {
    this.selectedKnowledgeBaseIds = normalizeKnowledgeBaseIds(input.selectedKnowledgeBaseIds)
    if (!isSessionMcpGatewayAvailable()) return undefined
    const apiGateway = application.getExisting('ApiGatewayService')!
    const lease = await apiGateway.issueSessionMcpGateway({
      ...input,
      isComputerAllowed: input.isComputerAllowed ?? (() => !input.headless && isHostComputerUseAllowed(input.agentId)),
      getSelectedKnowledgeBaseIds: input.getSelectedKnowledgeBaseIds ?? (() => this.selectedKnowledgeBaseIds),
      getAttachedSkills: input.getAttachedSkills ?? (() => this.attachedSkills ?? [])
    })
    if (input.signal.aborted) {
      await lease?.dispose()
      input.signal.throwIfAborted()
    }
    this.activeLease = lease
    this.knowledgeToolsAdvertised = Boolean(lease && hasKnowledgeAccess(input.agentId, this.selectedKnowledgeBaseIds))
    return lease
  }

  /**
   * Synchronize the admitted turn's ephemeral KB selection with the live gateway (F3).
   * Rebuilds only when a gateway or `kb_*` tool surface must appear without active SSE hot-reload.
   */
  async syncSelectedKnowledgeBaseIds(
    agentId: string,
    knowledgeBaseIds: readonly string[] | undefined,
    options: { canMountGateway: boolean }
  ): Promise<'current' | 'rebuild'> {
    if (knowledgeBaseIds === undefined) return 'current'
    const nextIds = normalizeKnowledgeBaseIds(knowledgeBaseIds)
    const prevIds = this.selectedKnowledgeBaseIds
    const changed = prevIds.length !== nextIds.length || prevIds.some((id, index) => id !== nextIds[index])
    const nextHasKb = hasKnowledgeAccess(agentId, nextIds)

    if (!this.activeLease) {
      if (nextHasKb && options.canMountGateway) return 'rebuild'
      this.selectedKnowledgeBaseIds = nextIds
      return 'current'
    }

    if (nextHasKb && !this.knowledgeToolsAdvertised && !this.canHotReloadTools()) {
      return 'rebuild'
    }
    if (!changed) return 'current'

    // Update the lease before mutating selectedKnowledgeBaseIds so providers reading the getter see the previous value.
    await this.activeLease.updateSelectedKnowledgeBaseIds?.(nextIds)
    this.selectedKnowledgeBaseIds = nextIds
    if (this.canHotReloadTools()) {
      this.knowledgeToolsAdvertised = nextHasKb
    }
    return 'current'
  }

  canHotReloadTools(): boolean {
    return Boolean(this.activeLease?.hasActiveSseSubscriber())
  }

  async notifyToolsChanged(): Promise<void> {
    await this.activeLease?.notifyToolsChanged()
  }

  expandPrompt(message: AgentSessionMessageEntity): Promise<AgentSessionMessageEntity> {
    return expandCustomLocalSkillPrompt(message, this.attachedSkills, this.useSkillBridge)
  }

  async dispose(): Promise<void> {
    const lease = this.activeLease
    this.activeLease = undefined
    this.selectedKnowledgeBaseIds = []
    this.knowledgeToolsAdvertised = false
    this.deliveredIdentityHash = undefined
    this.hadDeliveredIdentity = false
    this.onCommitIdentityHash = undefined
    this.deliveredSkillsHash = undefined
    this.hadDeliveredSkills = false
    this.onCommitSkillsHash = undefined
    this.fallbackPrompt.clear()
    await lease?.dispose()
  }
}
