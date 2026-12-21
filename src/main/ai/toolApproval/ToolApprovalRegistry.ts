import { loggerService } from '@logger'
import { Emitter, type Event } from '@main/core/lifecycle'
import type { PersonalAssistantApproval, PersonalAssistantApprovalPreview } from '@shared/ipc/schemas/ai'

const logger = loggerService.withContext('ToolApprovalRegistry')

/**
 * Driver-neutral tool-approval decision. Drivers map this to their SDK-native
 * result inside their own adapter/extension (Claude → `PermissionResult`, pi →
 * `tool_call` block/mutation) so no SDK type leaks into this shared path.
 */
export type DispatchDecision = {
  applicationScope?: 'always' | 'session' | 'reject'
  approved: boolean
  reason?: string
  /** Marks a reason the user actually supplied, so drivers can attribute it to the user rather
   *  than to the host (registry/abort strings must stay unattributed). */
  reasonSource?: 'user'
  /** Set when a policy/permission-mode re-evaluation settled the pending approval instead of a user click. */
  reevaluated?: boolean
  updatedInput?: Record<string, unknown>
}

type CoordinatorApproval = {
  contextId: string
  turnRef: string
  preview: PersonalAssistantApprovalPreview
  canApprove: () => boolean
  /** The execution session still owns the call, cancellation and policy changes. */
  worker?: {
    ownerSessionId: string
    deliveryId: string
    rootDeliveryId: string
    source: NonNullable<PersonalAssistantApproval['source']>
    isCurrent(): boolean
  }
}

type PendingApproval = {
  contextId?: string
  approvalId: string
  createdAt: number
  sessionId: string
  toolCallId: string
  toolName: string
  originalInput: Record<string, unknown>
  presentation: 'stream' | 'message' | 'application'
  resolve: (decision: DispatchDecision) => void
  reevaluate?: () => Promise<DispatchDecision | undefined>
  signal?: AbortSignal
  abortListener?: () => void
  coordinator?: CoordinatorApproval
}

type ApprovalRegistration = Pick<PendingApproval, 'sessionId' | 'contextId' | 'toolCallId' | 'presentation'>
type PendingApprovalRegistration = Omit<PendingApproval, 'abortListener' | 'presentation' | 'createdAt'> & {
  presentation?: PendingApproval['presentation']
}

/** An approval killed without a user decision — see `ToolApprovalRegistry.onAborted`. */
export type AbortedApproval = ApprovalRegistration & {
  approvalId: string
  /** The reason handed to the driver that was waiting on this approval. */
  reason: string
}

/** An approval settled automatically when permission mode or live policy changed. */
export type ResolvedApproval = ApprovalRegistration & {
  approvalId: string
  decision: DispatchDecision
}

/**
 * Main-side dispatcher for tool-approval decisions. Holds each pending tool
 * request until the renderer's `ai.tool.respond_approval` request arrives, then
 * resolves with the neutral `DispatchDecision`. This module is shared by every
 * agent-session driver; the SDK-native conversion lives in each driver.
 */
class ToolApprovalRegistry {
  private readonly pending = new Map<string, PendingApproval>()
  private readonly _onAborted = new Emitter<AbortedApproval>()
  private readonly _onAutoResolved = new Emitter<ResolvedApproval>()

  /**
   * Fired once for each pending approval cancelled by its signal or registry cleanup.
   * Listeners retire any persisted card parked at `approval-requested`.
   */
  public readonly onAborted: Event<AbortedApproval> = this._onAborted.event

  /**
   * Fired once for each pending approval settled automatically by `reevaluate()` (e.g., on
   * permission-mode change) so listeners can clear live/persisted approval cards.
   */
  public readonly onAutoResolved: Event<ResolvedApproval> = this._onAutoResolved.event

  /**
   * Register a pending approval. Returns `true` when the request is now pending a
   * renderer decision, `false` when it was resolved synchronously (duplicate id, or
   * an already-aborted signal). Callers must only surface the approval UI (emit a
   * `tool-approval-request`) when this returns `true` — otherwise the request has no
   * pending entry to answer, so the card can never be dispatched.
   */
  register(entry: PendingApprovalRegistration): boolean {
    const { approvalId, signal } = entry
    if (this.pending.has(approvalId)) {
      logger.warn('Duplicate approval registration — rejecting', { approvalId })
      entry.resolve({ approved: false, reason: 'Duplicate approval registration' })
      return false
    }

    if (signal?.aborted) {
      entry.resolve({ approved: false, reason: 'Tool request was cancelled before approval' })
      return false
    }

    const stored: PendingApproval = { ...entry, createdAt: Date.now(), presentation: entry.presentation ?? 'stream' }
    if (signal) {
      const abortListener = () => this.cancel([approvalId], 'aborted')
      stored.abortListener = abortListener
      signal.addEventListener('abort', abortListener, { once: true })
    }

    this.pending.set(approvalId, stored)
    return true
  }

  /** The pending call itself, so main can preview what approving it would do. */
  peekCall(approvalId: string): Pick<PendingApproval, 'sessionId' | 'toolName' | 'originalInput'> | undefined {
    const entry = this.pending.get(approvalId)
    if (!entry) return undefined
    return { sessionId: entry.sessionId, toolName: entry.toolName, originalInput: entry.originalInput }
  }

  /** Returns `undefined` for unknown ids (already dispatched / session expired). */
  peek(approvalId: string): ApprovalRegistration | undefined {
    const entry = this.pending.get(approvalId)
    if (!entry) return undefined
    return {
      sessionId: entry.sessionId,
      contextId: entry.contextId,
      toolCallId: entry.toolCallId,
      presentation: entry.presentation
    }
  }

  peekCoordinatorApproval(approvalId: string) {
    const pending = this.pending.get(approvalId)
    if (!pending?.coordinator || pending.presentation !== 'stream') return
    return {
      ...pending.coordinator,
      createdAt: pending.createdAt,
      sessionId: pending.sessionId,
      ownerSessionId: pending.coordinator.worker?.ownerSessionId ?? pending.sessionId
    }
  }

  pendingWorkInteraction(deliveryId: string): 'question' | 'approval' | undefined {
    let hasApproval = false
    for (const entry of this.pending.values()) {
      const worker = entry.coordinator?.worker
      if (entry.presentation !== 'stream' || !worker) continue
      if (worker.deliveryId !== deliveryId && worker.rootDeliveryId !== deliveryId) continue
      if (!worker.isCurrent()) continue
      if (entry.coordinator?.preview.kind === 'question') return 'question'
      hasApproval = true
    }
    return hasApproval ? 'approval' : undefined
  }

  listCoordinatorApprovalIds(sessionId: string): string[] {
    return [...this.pending.keys()].filter((id) => this.peekCoordinatorApproval(id)?.ownerSessionId === sessionId)
  }

  withdraw(approvalId: string, reason: string): void {
    this.cancel([approvalId], reason)
  }

  listForSession(sessionId: string) {
    return [...this.pending.values()]
      .filter((entry) => entry.sessionId === sessionId)
      .map((entry) => ({
        approvalId: entry.approvalId,
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        input: entry.originalInput
      }))
  }

  /** Returns `undefined` for unknown ids (already dispatched / session expired). */
  dispatch(approvalId: string, decision: DispatchDecision): ApprovalRegistration | undefined {
    if (this.pending.get(approvalId)?.coordinator?.preview.kind === 'question') return
    return this.settle(approvalId, decision)
  }

  /** Only the originating PA can supply an answer. Ordinary approval decisions cannot settle these calls. */
  dispatchWorkerQuestion(approvalId: string, decision: DispatchDecision): ApprovalRegistration | undefined {
    const pending = this.peekCoordinatorApproval(approvalId)
    if (pending?.preview.kind !== 'question' || !pending.worker?.isCurrent()) return
    return this.settle(approvalId, decision)
  }

  private settle(approvalId: string, decision: DispatchDecision): ApprovalRegistration | undefined {
    const entry = this.pending.get(approvalId)
    if (!entry) return undefined
    this.pending.delete(approvalId)
    this.detachAbort(entry)
    entry.resolve(decision)
    return {
      sessionId: entry.sessionId,
      contextId: entry.contextId,
      toolCallId: entry.toolCallId,
      presentation: entry.presentation
    }
  }

  abort(sessionId: string, reason = 'session-aborted', contextId?: string): number {
    const approvalIds = [...this.pending.values()]
      .filter((entry) => entry.sessionId === sessionId && (contextId === undefined || entry.contextId === contextId))
      .map((entry) => entry.approvalId)
    const count = this.cancel(approvalIds, reason)
    if (count > 0) logger.info('Aborted pending approvals', { sessionId, count, reason })
    return count
  }

  /**
   * Drop every pending approval. Call from the owning service's shutdown
   * path so the resolve callbacks don't strand dangling closures (and the
   * held tool promises don't hang forever) across a service restart.
   */
  clear(reason = 'service-shutdown'): number {
    const count = this.cancel([...this.pending.keys()], reason)
    if (count > 0) logger.info('Cleared all pending approvals', { count, reason })
    return count
  }

  size(): number {
    return this.pending.size
  }

  hasSession(sessionId: string): boolean {
    return [...this.pending.values()].some((entry) => entry.sessionId === sessionId)
  }

  /**
   * Re-evaluate pending tool approvals for `sessionId` (optionally scoped to `contextId`) after a
   * live permission-mode or tool-policy update. Entries without a `reevaluate` callback (such as
   * `AskUserQuestion`) or whose callback returns `undefined` remain pending.
   */
  async reevaluate(sessionId: string, contextId?: string): Promise<number> {
    const candidates = [...this.pending.values()].filter(
      (entry) =>
        entry.sessionId === sessionId &&
        (contextId === undefined || entry.contextId === contextId) &&
        entry.reevaluate !== undefined
    )
    if (candidates.length === 0) return 0

    const evaluations = await Promise.all(
      candidates.map(async (entry) => ({
        entry,
        decision: await entry.reevaluate!().catch((error) => {
          logger.warn('Failed to re-evaluate pending tool approval', {
            sessionId,
            approvalId: entry.approvalId,
            toolName: entry.toolName,
            error
          })
          return undefined
        })
      }))
    )

    let count = 0
    for (const { entry, decision } of evaluations) {
      if (!decision || this.pending.get(entry.approvalId) !== entry) continue
      const registration = this.dispatch(entry.approvalId, decision)
      if (!registration) continue
      count++
      this._onAutoResolved.fire({ ...registration, approvalId: entry.approvalId, decision })
    }
    return count
  }

  private cancel(approvalIds: readonly string[], reason: string): number {
    const aborted: AbortedApproval[] = []
    for (const approvalId of approvalIds) {
      const registration = this.settle(approvalId, { approved: false, reason })
      if (registration) aborted.push({ ...registration, approvalId, reason })
    }
    // Notify after the sweep so listeners can register new approvals.
    for (const entry of aborted) this._onAborted.fire(entry)
    return aborted.length
  }

  private detachAbort(entry: PendingApproval): void {
    if (entry.signal && entry.abortListener) {
      entry.signal.removeEventListener('abort', entry.abortListener)
    }
  }
}

export const toolApprovalRegistry = new ToolApprovalRegistry()
