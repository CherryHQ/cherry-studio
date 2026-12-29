import { application } from '@application'
import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { isAgentConfigApprovalTool } from '@main/ai/agents/agentConfigTool'
import {
  type DispatchDecision,
  type RegisteredApproval,
  toolApprovalRegistry
} from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type {
  AgentDelegationActivity,
  AgentDelegationListItem,
  AgentDelegationSnapshot
} from '@shared/ai/agentSessionDelivery'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { normalizeSubagentDelegation } from '@shared/ai/agentSubagentDelegation'
import { getLocalAgentModelSelection } from '@shared/ai/localAgent'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { CherryMessagePart } from '@shared/data/types/message'
import { type CommandApprovalDetails, createSubagentDeliveryPart, readCherryCallMeta } from '@shared/data/types/uiParts'

import { isForwardDelegationRequest } from './subagentDelegation'

const logger = loggerService.withContext('AgentDelegationService')
const DELEGATION_TIMEOUT_MS = 10 * 60_000
const APPROVAL_REVIEW_TIMEOUT_MS = 45_000
const MAX_APPROVAL_INPUT_CHARS = 8000
const MAX_ACTIVITY_PREVIEW_CHARS = 48
const MAX_TERMINAL_SUMMARY_CACHE_SIZE = 500
class DelegationSettled extends Error {}

function isStructuredUserQuestionApproval(
  toolName: string,
  input: Record<string, unknown>,
  canonicalTool?: CanonicalToolCall
): boolean {
  if (toolName === 'AskUserQuestion' || canonicalTool?.kind === 'ask_user_question') return true
  if (Array.isArray(input.questions)) return true
  return typeof input.question === 'string' && Array.isArray(input.options)
}

const CANONICAL_KIND_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  edit: 'Edit',
  multi_edit: 'MultiEdit',
  write: 'Write',
  shell: 'Bash',
  read: 'Read',
  grep: 'Grep',
  glob: 'Glob',
  web_fetch: 'WebFetch',
  web_search: 'WebSearch'
}

function resolveApprovalDisplayToolName(toolName: string, canonicalTool?: CanonicalToolCall): string {
  if (
    canonicalTool &&
    'rawName' in canonicalTool &&
    typeof canonicalTool.rawName === 'string' &&
    canonicalTool.rawName.trim() &&
    canonicalTool.rawName.trim() !== 'Tool'
  ) {
    return canonicalTool.rawName.trim()
  }
  if (
    canonicalTool &&
    'name' in canonicalTool &&
    typeof canonicalTool.name === 'string' &&
    canonicalTool.name.trim() &&
    canonicalTool.name.trim() !== 'Tool'
  ) {
    return canonicalTool.name.trim()
  }
  if (toolName && toolName !== 'Tool') return toolName
  if (
    canonicalTool &&
    'title' in canonicalTool &&
    typeof canonicalTool.title === 'string' &&
    canonicalTool.title.trim() &&
    canonicalTool.title.trim() !== 'Tool'
  ) {
    return canonicalTool.title.trim()
  }
  if (canonicalTool?.kind && CANONICAL_KIND_DISPLAY_NAMES[canonicalTool.kind]) {
    return CANONICAL_KIND_DISPLAY_NAMES[canonicalTool.kind]
  }
  return toolName
}

function hasInputEditContent(input: Record<string, unknown>): boolean {
  return (
    typeof input.content === 'string' ||
    typeof input.new_string === 'string' ||
    typeof input.newString === 'string' ||
    typeof input.newText === 'string' ||
    typeof input.patch === 'string' ||
    typeof input.diff === 'string' ||
    Array.isArray(input.edits) ||
    Array.isArray(input.changes)
  )
}

/**
 * Build a complete, execution-output-stripped inspection payload for parent-agent arbitration.
 * Returns `undefined` when required diff/mutation details are missing so the request escalates to the user.
 */
function buildInspectableApprovalPayload(
  toolName: string,
  input: Record<string, unknown>,
  canonicalTool?: CanonicalToolCall,
  commandPolicy?: CommandApprovalDetails
): Record<string, unknown> | undefined {
  if (!canonicalTool) {
    if (toolName === 'Tool' && Object.keys(input).length === 0) {
      return undefined
    }
    if (
      /^(?:edit|multi_?edit|write|write_?file|create_?file|replace|apply_?patch)$/i.test(toolName.trim()) &&
      !hasInputEditContent(input)
    ) {
      return undefined
    }
  }
  if (canonicalTool) {
    if (canonicalTool.kind === 'write') {
      const hasWriteBody =
        typeof canonicalTool.content === 'string' ||
        Boolean(canonicalTool.hunks && canonicalTool.hunks.length > 0) ||
        hasInputEditContent(input)
      if (!hasWriteBody) return undefined
    } else if (canonicalTool.kind === 'edit') {
      if (canonicalTool.partial || canonicalTool.editStats?.inOutput) return undefined
      const hasEditBody =
        typeof canonicalTool.newString === 'string' ||
        Boolean(canonicalTool.hunks && canonicalTool.hunks.length > 0) ||
        hasInputEditContent(input)
      if (!hasEditBody) return undefined
    } else if (canonicalTool.kind === 'multi_edit') {
      if (canonicalTool.partial || canonicalTool.edits.length === 0) return undefined
    } else if (canonicalTool.kind === 'shell') {
      const hasCommand =
        Boolean(canonicalTool.command?.trim()) || (typeof input.command === 'string' && input.command.trim().length > 0)
      if (!hasCommand) return undefined
    } else if (canonicalTool.kind === 'generic' && canonicalTool.category === 'file') {
      const hasDiffOrCodeBlock = Boolean(
        canonicalTool.blocks?.some((block) => block.type === 'diff' || block.type === 'code')
      )
      if (!hasDiffOrCodeBlock && !hasInputEditContent(input)) return undefined
    }
  }

  let sanitizedCanonical: Record<string, unknown> | undefined
  if (canonicalTool && typeof canonicalTool === 'object') {
    const rest = { ...(canonicalTool as Record<string, unknown>) }
    delete rest.output
    delete rest.status
    delete rest.turnEnded
    sanitizedCanonical = rest
  }

  return {
    input,
    ...(sanitizedCanonical ? { operation: sanitizedCanonical } : {}),
    ...(commandPolicy
      ? {
          commandPolicy: {
            ...(commandPolicy.cwd ? { cwd: commandPolicy.cwd } : {}),
            reason: commandPolicy.reason,
            rules: commandPolicy.rules
          }
        }
      : {})
  }
}

function isToolPart(part: CherryMessagePart): boolean {
  return part.type === 'dynamic-tool' || part.type.startsWith('tool-')
}

function extractDelegationToolLabel(part: CherryMessagePart): string | undefined {
  const canonical = readCherryCallMeta(part as { callProviderMetadata?: unknown })?.canonicalTool
  const candidate =
    (canonical && 'title' in canonical && typeof canonical.title === 'string' && canonical.title.trim()) ||
    (canonical && 'rawName' in canonical && typeof canonical.rawName === 'string' && canonical.rawName.trim()) ||
    (part.type === 'dynamic-tool' ? part.toolName : part.type.startsWith('tool-') ? part.type.slice(5) : undefined)
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined
}

function extractReplyPreview(text: string): string | undefined {
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^[#>*\-+\d.\s`]+/, '')
      .replace(/`+$/g, '')
      .trim()
    if (!cleaned) continue
    return cleaned.length > MAX_ACTIVITY_PREVIEW_CHARS
      ? `${cleaned.slice(0, MAX_ACTIVITY_PREVIEW_CHARS - 1)}…`
      : cleaned
  }
  return undefined
}

interface ApprovalArbitrationState {
  status: 'reviewing' | 'escalated'
  originSessionId: string
  requestId: string
  targetSessionId: string
  turnRef: string
  toolName: string
  timer?: ReturnType<typeof setTimeout>
  reviewDeliveryId?: string
}

interface CachedTerminalSummary {
  statusAt: string
  activeModelName?: string
  activity?: AgentDelegationActivity
}

@Injectable('AgentDelegationService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['AgentSessionDeliveryService', 'AgentSessionRuntimeService', 'AiStreamManager'])
export class AgentDelegationService extends BaseService {
  private readonly inFlight = new Map<Promise<void>, string>()
  private readonly pauseHolds = new Set<symbol>()
  private readonly approvalStates = new Map<string, ApprovalArbitrationState>()
  private readonly terminalSummaryCache = new Map<string, CachedTerminalSummary>()
  private stopping = false

  protected override onInit(): void {
    this.stopping = false
    const unregisterDeliveryObserver = application
      .getExisting('AgentSessionDeliveryService')
      ?.registerDeliveryObserver?.({
        validateBeforeDispatch: (message) => {
          const approvalReview = message.delivery?.approvalReview
          if (!approvalReview) return { ok: true }
          if (this.isApprovalReviewActive(approvalReview.approvalId, message.id)) return { ok: true }
          this.onApprovalReviewSettled(approvalReview.approvalId)
          return {
            ok: false,
            error: {
              code: 'APPROVAL_SETTLED',
              message: 'The subagent approval request was already settled'
            }
          }
        },
        onDeliverySettled: (message) => {
          const approvalId = message.delivery?.approvalReview?.approvalId
          if (approvalId) this.onApprovalReviewSettled(approvalId)
        }
      })
    if (unregisterDeliveryObserver) {
      this.registerDisposable(unregisterDeliveryObserver)
    }
    this.registerDisposable(
      toolApprovalRegistry.onRegistered((entry) => {
        this.handleApprovalRegistered(entry)
      })
    )
    this.registerDisposable(toolApprovalRegistry.onAborted((event) => this.clearApprovalState(event.approvalId)))
    this.registerDisposable(toolApprovalRegistry.onAutoResolved((event) => this.clearApprovalState(event.approvalId)))
    this.registerDisposable(toolApprovalRegistry.onDispatched((event) => this.clearApprovalState(event.approvalId)))
    this.registerDisposable(
      agentService.onAgentUpdated(({ agent }) => {
        if (agent.type === 'local' && !agent.localRuntime?.enabled) {
          void this.cancelMatching(
            (message) => message.delivery?.receiver.agentId === agent.id,
            'TARGET_UNAVAILABLE'
          ).catch((error) => logger.error('Failed to cancel disabled Agent delegations', error))
        }
      })
    )
    this.registerInterval(async () => {
      if (this.isPaused) return
      await this.cancelMatching(
        (message) => Date.now() - Date.parse(message.createdAt) >= DELEGATION_TIMEOUT_MS,
        'TIMEOUT'
      )
    }, 5_000)
  }

  protected override async onStop(): Promise<void> {
    this.stopping = true
    for (const state of this.approvalStates.values()) {
      if (state.timer) clearTimeout(state.timer)
    }
    this.approvalStates.clear()
    this.terminalSummaryCache.clear()
    await Promise.allSettled([...this.inFlight.keys()])
  }

  get isPaused(): boolean {
    return this.pauseHolds.size > 0
  }

  pause(reason?: string): Disposable {
    const token = Symbol(reason)
    this.pauseHolds.add(token)
    return {
      dispose: () => {
        this.pauseHolds.delete(token)
      }
    }
  }

  async drainInFlight({ timeoutMs }: { timeoutMs: number }): Promise<{ stragglerIds: string[] }> {
    const deadline = Date.now() + timeoutMs
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      const snapshot = [...this.inFlight.keys()]
      const remaining = deadline - Date.now()
      await Promise.race([
        Promise.allSettled(snapshot),
        new Promise<void>((resolve) => setTimeout(resolve, Math.max(remaining, 0)))
      ])
    }
    return { stragglerIds: [...this.inFlight.values()] }
  }

  listActiveWork(): Array<{ id: string; summary: string }> {
    return [...this.inFlight.values()].map((id) => ({ id, summary: 'Agent delegation cancellation' }))
  }

  private clearApprovalState(approvalId: string): void {
    const state = this.approvalStates.get(approvalId)
    if (state?.timer) clearTimeout(state.timer)
    if (state) this.retractApprovalReview(state)
    this.approvalStates.delete(approvalId)
  }

  private escalateApproval(approvalId: string): void {
    const state = this.approvalStates.get(approvalId)
    if (!state || state.status !== 'reviewing') return
    if (state.timer) clearTimeout(state.timer)
    state.timer = undefined
    state.status = 'escalated'
    this.retractApprovalReview(state)
  }

  /** Drop a still-queued approval-review turn once its approval has already been settled or escalated. */
  private retractApprovalReview(state: ApprovalArbitrationState): void {
    if (!state.reviewDeliveryId) return
    try {
      const updated = agentSessionMessageService.transitionSessionDelivery(
        state.originSessionId,
        state.reviewDeliveryId,
        'failed',
        {
          expected: ['accepted'],
          outcome: 'failed',
          error: {
            code: 'APPROVAL_SETTLED',
            message: 'The subagent approval request was already settled'
          }
        }
      )
      if (updated) {
        logger.info('Retracted settled subagent approval review', {
          originSessionId: state.originSessionId,
          requestId: state.requestId,
          reviewDeliveryId: state.reviewDeliveryId
        })
        application.getExisting('AgentSessionDeliveryService')?.kick(state.originSessionId)
      }
    } catch (error) {
      logger.warn('Failed to retract subagent approval review', {
        originSessionId: state.originSessionId,
        requestId: state.requestId,
        reviewDeliveryId: state.reviewDeliveryId,
        error
      })
    }
  }

  private hasConfiguredSubagentRoster(originSessionId: string): boolean {
    try {
      const originSession = agentSessionService.getById(originSessionId)
      return Boolean(
        normalizeSubagentDelegation(originSession.subagentDelegation ?? undefined, originSession.agentId ?? undefined)
      )
    } catch {
      return false
    }
  }

  private handleApprovalRegistered(entry: RegisteredApproval): void {
    if (this.stopping || this.isPaused) return
    const { approvalId, sessionId, toolName, input, canonicalTool, commandPolicy, presentation } = entry
    // Application-wide modals (e.g. Computer Use) and UI-previewed agent config changes always require human UI.
    if (presentation === 'application' || isAgentConfigApprovalTool(toolName)) return

    const req = agentSessionMessageService
      .listRecoverableSessionDeliveries(sessionId)
      .find((message) => isForwardDelegationRequest(message.delivery) && message.delivery!.status === 'delivering')
    if (!req?.delivery) return

    const originSessionId = req.delivery.sender.sessionId
    // Parent-model arbitration is enabled only when the session explicitly configured a subagent roster.
    if (!this.hasConfiguredSubagentRoster(originSessionId)) return

    const liveTurnRef = application.get('AgentSessionRuntimeService').getLiveAssistantMessageId(sessionId)
    if (!req.delivery.turnRef || !liveTurnRef || req.delivery.turnRef !== liveTurnRef) return

    // Structured user questions (e.g. AskUserQuestion) require native selections, not boolean permissions.
    if (isStructuredUserQuestionApproval(toolName, input, canonicalTool)) return

    const inspectablePayload = buildInspectableApprovalPayload(toolName, input, canonicalTool, commandPolicy)
    if (!inspectablePayload) return

    let serializedPayload: string
    try {
      serializedPayload = JSON.stringify(inspectablePayload, null, 2)
    } catch {
      return
    }
    // Never ask the parent model to approve an operation whose full parameters/diffs exceed the inspection ceiling.
    if (serializedPayload.length > MAX_APPROVAL_INPUT_CHARS) return

    const displayToolName = resolveApprovalDisplayToolName(toolName, canonicalTool)
    const subagentName = req.delivery.receiverSnapshot?.agentName || req.delivery.receiver.agentId
    const timer = setTimeout(() => this.escalateApproval(approvalId), APPROVAL_REVIEW_TIMEOUT_MS)
    const state: ApprovalArbitrationState = {
      status: 'reviewing',
      originSessionId,
      requestId: req.id,
      targetSessionId: sessionId,
      turnRef: req.delivery.turnRef,
      toolName: displayToolName,
      timer
    }
    this.approvalStates.set(approvalId, state)

    try {
      const reviewContent = [
        `Subagent "${subagentName}" is requesting permission to run tool \`${displayToolName}\`.`,
        `request_id: "${req.id}"`,
        `approval_id: "${approvalId}"`,
        'Operation details:',
        '```json',
        serializedPayload,
        '```',
        'Please review and call `delegation_respond_approval` with decision `"approve"`, `"deny"`, or `"ask_user"`.'
      ].join('\n')
      const review = application.get('AgentSessionDeliveryService').accept({
        delegation: true,
        senderAgentId: req.delivery.receiver.agentId,
        senderSessionId: sessionId,
        receiverSessionId: originSessionId,
        replyPolicy: 'none',
        approvalReview: {
          requestId: req.id,
          approvalId,
          subagentName,
          toolName: displayToolName
        },
        parts: [createSubagentDeliveryPart({ kind: 'approval-review', content: reviewContent })]
      })
      state.reviewDeliveryId = review.id
    } catch (error) {
      logger.warn('Failed to route subagent approval to main agent; escalating to user', {
        approvalId,
        sessionId,
        originSessionId,
        error
      })
      this.escalateApproval(approvalId)
    }
  }

  isApprovalReviewActive(approvalId: string, reviewDeliveryId: string): boolean {
    if (!toolApprovalRegistry.peek(approvalId)) return false
    const state = this.approvalStates.get(approvalId)
    return Boolean(state && state.status === 'reviewing' && state.reviewDeliveryId === reviewDeliveryId)
  }

  onApprovalReviewSettled(approvalId: string): void {
    const state = this.approvalStates.get(approvalId)
    if (!state || state.status !== 'reviewing') return
    if (!toolApprovalRegistry.peek(approvalId)) {
      this.clearApprovalState(approvalId)
      return
    }
    this.escalateApproval(approvalId)
  }

  arbitrate(
    originSessionId: string,
    requestId: string,
    approvalId: string,
    decision: 'approve' | 'deny' | 'ask_user',
    reason?: string
  ): { ok: boolean; decision: 'approved' | 'denied' | 'escalated' } {
    const req = this.request(originSessionId, requestId)
    const pending = toolApprovalRegistry.peekCall(approvalId)
    const state = this.approvalStates.get(approvalId)
    const runtime = application.get('AgentSessionRuntimeService')
    const ownsApprovalState = Boolean(
      state && state.originSessionId === originSessionId && state.requestId === requestId
    )
    if (
      !pending ||
      pending.sessionId !== req.sessionId ||
      !state ||
      !ownsApprovalState ||
      state.status !== 'reviewing' ||
      state.targetSessionId !== req.sessionId ||
      req.delivery?.status !== 'delivering' ||
      !req.delivery.turnRef ||
      req.delivery.turnRef !== state.turnRef ||
      runtime.getLiveAssistantMessageId(req.sessionId) !== state.turnRef
    ) {
      if (ownsApprovalState && (!pending || pending.sessionId !== req.sessionId)) {
        this.clearApprovalState(approvalId)
      }
      return {
        ok: false,
        decision: ownsApprovalState && state?.status === 'escalated' ? 'escalated' : 'denied'
      }
    }
    if (decision === 'ask_user') {
      this.escalateApproval(approvalId)
      return { ok: true, decision: 'escalated' }
    }
    const result = runtime.respondToolApproval(
      approvalId,
      {
        approved: decision === 'approve',
        ...(reason ? { reason } : decision === 'deny' ? { reason: 'Denied by main agent' } : {})
      },
      undefined,
      undefined,
      {
        source: 'delegation-parent',
        allowInternalAnchorResolution: true
      }
    )
    if (!result.ok) {
      if (!toolApprovalRegistry.peek(approvalId)) {
        this.clearApprovalState(approvalId)
        return { ok: false, decision: 'denied' }
      }
      this.escalateApproval(approvalId)
      return { ok: false, decision: 'escalated' }
    }
    this.clearApprovalState(approvalId)
    const effectiveApproved = decision === 'approve' && result.approved !== false
    const downgraded = decision === 'approve' && result.approved === false
    return {
      ok: !downgraded,
      decision: effectiveApproved ? 'approved' : 'denied'
    }
  }

  private request(
    originSessionId: string,
    requestId: string,
    options: { requireActiveOrigin?: boolean } = {}
  ): AgentSessionMessageEntity {
    if (options.requireActiveOrigin ?? true) {
      agentSessionService.getById(originSessionId)
    }
    const related = agentSessionMessageService.listSessionDeliveries({ sessionId: originSessionId, requestId })
    const request = related.find(
      (message) =>
        message.id === requestId &&
        isForwardDelegationRequest(message.delivery) &&
        message.delivery!.sender.sessionId === originSessionId
    )
    if (!request) throw new Error('Delegation does not belong to this Session')
    return request
  }

  private findChildAssistantMessage(
    request: AgentSessionMessageEntity,
    terminal: boolean,
    replySourceMessageId?: string | null
  ): AgentSessionMessageEntity | undefined {
    const delivery = request.delivery!
    try {
      if (terminal && replySourceMessageId) {
        return agentSessionMessageService.getSessionMessage(request.sessionId, replySourceMessageId, {
          deferToolOutputs: true
        })
      }
      const runtime = application.get('AgentSessionRuntimeService')
      const turnMessageId =
        delivery.turnRef ?? (!terminal ? runtime.getLiveAssistantMessageId(request.sessionId) : undefined)
      if (turnMessageId) {
        return agentSessionMessageService.getSessionMessage(request.sessionId, turnMessageId, {
          deferToolOutputs: true
        })
      }
      return agentSessionMessageService
        .listSessionMessages(request.sessionId, { limit: 6, deferToolOutputs: true })
        .items.find((msg) => msg.role === 'assistant')
    } catch {
      return undefined
    }
  }

  private resolveActiveModelName(
    sessionId: string,
    assistantMessage: AgentSessionMessageEntity | undefined,
    terminal: boolean
  ): string | undefined {
    if (!terminal) {
      try {
        const runtime = application.get('AgentSessionRuntimeService')
        const view = runtime.getLocalSessionView?.(sessionId)
        const active = view?.info?.activeModel
        if (active) {
          const match = view.info?.models?.find((option) => option.id === active.id)
          const resolved = (match?.name || active.name || active.id)?.trim()
          if (resolved) return resolved
        }
      } catch {
        // Fall back to persisted turn metadata when live runtime view is unavailable.
      }
    }
    const localTurnUsageModel = assistantMessage?.data?.localTurnUsage?.model
    if (typeof localTurnUsageModel === 'string' && localTurnUsageModel.trim()) {
      return localTurnUsageModel.trim()
    }
    if (typeof assistantMessage?.modelId === 'string' && assistantMessage.modelId.trim()) {
      return assistantMessage.modelId.trim()
    }
    return undefined
  }

  private resolveDelegationActivity(
    request: AgentSessionMessageEntity,
    terminal: boolean,
    assistantMessage: AgentSessionMessageEntity | undefined,
    approvals: AgentDelegationSnapshot['approvals'],
    reviewingApprovals: NonNullable<AgentDelegationSnapshot['reviewingApprovals']>
  ): AgentDelegationActivity | undefined {
    const delivery = request.delivery!
    const parts: readonly CherryMessagePart[] = assistantMessage?.data.parts ?? []

    const toolCount = parts.filter(isToolPart).length
    if (approvals.length > 0) {
      return {
        kind: 'awaiting_approval',
        detail: approvals[0].toolName,
        ...(toolCount > 0 ? { toolCount } : {})
      }
    }
    if (reviewingApprovals.length > 0) {
      return {
        kind: 'reviewing_approval',
        detail: reviewingApprovals[0].toolName,
        ...(toolCount > 0 ? { toolCount } : {})
      }
    }
    if (!terminal) {
      for (let index = parts.length - 1; index >= 0; index -= 1) {
        const part = parts[index]
        if (isToolPart(part)) {
          return {
            kind: 'tool',
            detail: extractDelegationToolLabel(part),
            ...(toolCount > 0 ? { toolCount } : {})
          }
        }
        if (part.type === 'reasoning') {
          return { kind: 'thinking', ...(toolCount > 0 ? { toolCount } : {}) }
        }
        if (part.type === 'text' && part.text.trim()) {
          return { kind: 'writing', ...(toolCount > 0 ? { toolCount } : {}) }
        }
      }
      return { kind: 'starting' }
    }
    const isCancelled = delivery.error?.code === 'CANCELLED' || delivery.outcome === 'interrupted'
    const isFailed = !isCancelled && (delivery.outcome === 'failed' || delivery.status === 'failed')
    if (isCancelled || isFailed) return toolCount > 0 ? { kind: 'completed', toolCount } : undefined

    let preview: string | undefined
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const part = parts[index]
      if (part.type === 'text' && part.text.trim()) {
        preview = extractReplyPreview(part.text)
        if (preview) break
      }
    }
    return {
      kind: 'completed',
      ...(preview ? { detail: preview } : {}),
      ...(toolCount > 0 ? { toolCount } : {})
    }
  }

  private rememberTerminalSummary(cacheKey: string, summary: CachedTerminalSummary): void {
    if (this.terminalSummaryCache.has(cacheKey)) {
      this.terminalSummaryCache.delete(cacheKey)
    } else if (this.terminalSummaryCache.size >= MAX_TERMINAL_SUMMARY_CACHE_SIZE) {
      const oldestKey = this.terminalSummaryCache.keys().next().value
      if (oldestKey !== undefined) this.terminalSummaryCache.delete(oldestKey)
    }
    this.terminalSummaryCache.set(cacheKey, summary)
  }

  private buildSnapshot(
    originSessionId: string,
    request: AgentSessionMessageEntity,
    target: AgentSessionEntity,
    replySourceMessageId?: string | null
  ): AgentDelegationSnapshot {
    const delivery = request.delivery!
    const terminal = delivery.status === 'consumed' || delivery.status === 'failed'
    const rawApprovals =
      !terminal &&
      delivery.status === 'delivering' &&
      application.get('AgentSessionRuntimeService').getLiveAssistantMessageId(request.sessionId) === delivery.turnRef
        ? toolApprovalRegistry
            .listForSession(request.sessionId)
            .filter((approval) => approval.presentation !== 'application')
        : []
    const reviewingApprovals: Array<{ approvalId: string; toolName: string }> = []
    const approvals: AgentDelegationSnapshot['approvals'] = []
    for (const approval of rawApprovals) {
      const displayToolName = resolveApprovalDisplayToolName(approval.toolName, approval.canonicalTool)
      const state = this.approvalStates.get(approval.approvalId)
      if (state?.status === 'reviewing') {
        reviewingApprovals.push({ approvalId: approval.approvalId, toolName: state.toolName || displayToolName })
      } else {
        approvals.push({
          approvalId: approval.approvalId,
          toolCallId: approval.toolCallId,
          toolName: displayToolName,
          input: approval.input
        })
      }
    }
    const cacheKey = `${originSessionId}:${request.id}`
    const cachedTerminal = terminal ? this.terminalSummaryCache.get(cacheKey) : undefined
    const cacheHit = cachedTerminal && cachedTerminal.statusAt === delivery.statusAt
    const assistantMessage = cacheHit
      ? undefined
      : this.findChildAssistantMessage(request, terminal, replySourceMessageId)
    let localModel = agentSessionService.getLocalModel(request.sessionId) ?? null
    let agentDefaultModel: string | null = null
    if (target.agentId) {
      try {
        agentDefaultModel = agentService.getAgent(target.agentId)?.model ?? null
        if (!localModel) {
          const binding = agentProviderService.getProjection(target.agentId)
          if (binding?.enabled) {
            localModel = getLocalAgentModelSelection(binding)
          }
        }
      } catch {
        // Ignore unavailable agent/provider projection on cold lookup.
      }
    }
    const activeModelName = cacheHit
      ? cachedTerminal.activeModelName
      : this.resolveActiveModelName(request.sessionId, assistantMessage, terminal)
    const activity = cacheHit
      ? cachedTerminal.activity
      : this.resolveDelegationActivity(request, terminal, assistantMessage, approvals, reviewingApprovals)
    if (terminal && !cacheHit) {
      this.rememberTerminalSummary(cacheKey, {
        statusAt: delivery.statusAt,
        activeModelName,
        activity
      })
    }
    const agentName = delivery.receiverSnapshot?.agentName ?? ''
    const snapshotSessionName = delivery.receiverSnapshot?.sessionName?.trim()
    const targetSessionName = target.name?.trim()
    const rawSessionName =
      (snapshotSessionName && snapshotSessionName !== agentName ? snapshotSessionName : undefined) ??
      (targetSessionName && targetSessionName !== agentName ? targetSessionName : undefined)
    let configuredRole: string | undefined
    if (!rawSessionName) {
      try {
        configuredRole = normalizeSubagentDelegation(agentSessionService.getSubagentDelegation(originSessionId))
          ?.members.find((member) => member.agentId === target.agentId)
          ?.role?.trim()
      } catch {
        // Ignore unavailable origin session config on cold lookup.
      }
    }
    const taskTitle = rawSessionName || configuredRole || undefined
    return {
      requestId: request.id,
      originSessionId,
      targetSessionId: request.sessionId,
      agentName,
      ...(taskTitle ? { taskTitle } : {}),
      workspacePath: getSessionWorkingDirectory(target),
      delivery,
      model: target.model ?? agentDefaultModel,
      localModel,
      ...(activeModelName ? { activeModelName } : {}),
      ...(activity ? { activity } : {}),
      startedAt: request.createdAt,
      approvals,
      ...(reviewingApprovals.length > 0 ? { reviewingApprovals } : {}),
      terminal
    }
  }

  read(originSessionId: string, requestId: string): AgentDelegationSnapshot {
    agentSessionService.getById(originSessionId)
    const related = agentSessionMessageService.listSessionDeliveries({ sessionId: originSessionId, requestId })
    const request = related.find(
      (message) =>
        message.id === requestId &&
        isForwardDelegationRequest(message.delivery) &&
        message.delivery!.sender.sessionId === originSessionId
    )
    if (!request) throw new Error('Delegation does not belong to this Session')
    const replySourceMessageId = related.find((message) => message.delivery?.inReplyTo === requestId)?.delivery
      ?.sourceMessageId
    const target = agentSessionService.getById(request.sessionId)
    return this.buildSnapshot(originSessionId, request, target, replySourceMessageId)
  }

  list(originSessionId: string): AgentDelegationListItem[] {
    try {
      agentSessionService.getById(originSessionId)
    } catch {
      return []
    }
    const forwardRequests = agentSessionMessageService.listForwardDelegationDeliveries(originSessionId, 50)
    const replySourceByRequestId = agentSessionMessageService.findDeliveryReplySourcesByRequestIds(
      originSessionId,
      forwardRequests.map((message) => message.id)
    )
    const items: AgentDelegationListItem[] = []
    for (const message of forwardRequests) {
      const delivery = message.delivery!
      let target: AgentSessionEntity
      try {
        target = agentSessionService.getById(message.sessionId)
      } catch {
        continue
      }
      items.push({
        ...this.buildSnapshot(originSessionId, message, target, replySourceByRequestId.get(message.id)),
        agentId: delivery.receiver.agentId,
        sessionName: target.name || delivery.receiverSnapshot?.sessionName || '',
        createdAt: message.createdAt
      })
    }
    return items
  }

  async cancel(
    originSessionId: string,
    requestId: string,
    reason = 'CANCELLED',
    options: { requireActiveOrigin?: boolean; allowDuringDeliveryPause?: boolean } = {}
  ): Promise<void> {
    if (this.stopping) throw new Error('Delegation service is stopping')
    const operation = this.cancelRequest(originSessionId, requestId, reason, options)
    this.inFlight.set(operation, `cancel:${requestId}`)
    try {
      await operation
    } finally {
      this.inFlight.delete(operation)
    }
  }

  private async cancelRequest(
    originSessionId: string,
    requestId: string,
    reason: string,
    options: { requireActiveOrigin?: boolean; allowDuringDeliveryPause?: boolean } = {}
  ): Promise<void> {
    const request = this.request(originSessionId, requestId, options)
    const manager = application.get('AiStreamManager')
    const runtime = application.get('AgentSessionRuntimeService')
    const deliveries = application.get('AgentSessionDeliveryService')
    if (
      manager.isWriteQuiesced ||
      (!options.allowDuringDeliveryPause && (deliveries.isWriteQuiesced || this.isPaused))
    ) {
      throw new Error('Delegation writes are paused')
    }
    try {
      await manager.abortAndDrain(buildAgentSessionTopicId(request.sessionId), reason, () => {
        const current = this.request(originSessionId, requestId, options)
        const delivery = current.delivery!
        if (delivery.status === 'consumed' || delivery.status === 'failed') throw new DelegationSettled()
        const error = {
          code: reason,
          message:
            reason === 'TIMEOUT' ? 'Delegated task exceeded its ten-minute deadline' : 'Delegated task was cancelled'
        }
        if (delivery.status === 'accepted') {
          const result = agentSessionMessageService.failSessionDelivery(current, error)
          if (result) deliveries.kick(result.sessionId)
          throw new DelegationSettled()
        }
        if (runtime.getLiveAssistantMessageId(current.sessionId) !== delivery.turnRef) throw new DelegationSettled()
        agentSessionMessageService.transitionSessionDelivery(current.sessionId, current.id, 'delivering', {
          expected: ['delivering'],
          error
        })
      })
    } catch (error) {
      if (!(error instanceof DelegationSettled)) throw error
    }
  }

  respond(originSessionId: string, requestId: string, approvalId: string, decision: DispatchDecision): boolean {
    const snapshot = this.read(originSessionId, requestId)
    if (!snapshot.approvals.some((approval) => approval.approvalId === approvalId)) return false
    const result = application
      .get('AgentSessionRuntimeService')
      .respondToolApproval(approvalId, decision, undefined, undefined, {
        source: 'user',
        allowInternalAnchorResolution: true
      })
    if (result.ok) this.clearApprovalState(approvalId)
    return result.ok
  }

  async cancelOwnedBy(sessionIds: string[], options: { throwOnFailure?: boolean } = {}): Promise<void> {
    if (sessionIds.length === 0) return
    const owners = new Set(sessionIds)
    await this.cancelMatching(
      (message) => owners.has(message.delivery!.sender.sessionId) && !owners.has(message.sessionId),
      'CALLER_SESSION_DELETED',
      { allowDuringDeliveryPause: true, throwOnFailure: options.throwOnFailure }
    )
  }

  private async cancelMatching(
    predicate: (message: AgentSessionMessageEntity) => boolean,
    reason: string,
    options: { allowDuringDeliveryPause?: boolean; throwOnFailure?: boolean } = {}
  ): Promise<void> {
    const failures: unknown[] = []
    for (const message of agentSessionMessageService.listRecoverableSessionDeliveries()) {
      if (!isForwardDelegationRequest(message.delivery) || !predicate(message)) continue
      try {
        await this.cancel(message.delivery!.sender.sessionId, message.id, reason, {
          requireActiveOrigin: false,
          allowDuringDeliveryPause: options.allowDuringDeliveryPause
        })
      } catch (error) {
        logger.warn('Failed to cancel matching delegation', {
          originSessionId: message.delivery!.sender.sessionId,
          requestId: message.id,
          reason,
          error
        })
        if (options.throwOnFailure) {
          const latest = agentSessionMessageService
            .listRecoverableSessionDeliveries(message.sessionId)
            .find((candidate) => candidate.id === message.id)
          if (latest) failures.push(error)
        }
      }
    }
    if (failures.length > 0) {
      throw failures[0] instanceof Error
        ? failures[0]
        : new Error(`Failed to cancel ${failures.length} delegated subagent run(s)`)
    }
  }
}
