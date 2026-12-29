import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { loggerService } from '@logger'
import { Emitter, type Event } from '@main/core/lifecycle'
import type { CommandApprovalDetails } from '@shared/data/types/uiParts'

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
  /** Marks who supplied `reason`, distinguishing direct human feedback from delegating parent-agent arbitration. */
  reasonSource?: 'user' | 'delegation-parent'
  /** Set when a policy/permission-mode re-evaluation settled the pending approval instead of a user click. */
  reevaluated?: boolean
  updatedInput?: Record<string, unknown>
}

type PendingApproval = {
  contextId?: string
  approvalId: string
  sessionId: string
  toolCallId: string
  toolName: string
  originalInput: Record<string, unknown>
  canonicalTool?: CanonicalToolCall
  commandPolicy?: CommandApprovalDetails
  anchorMessageId?: string
  presentation: 'stream' | 'message' | 'application'
  resolve: (decision: DispatchDecision) => void
  reevaluate?: () => Promise<DispatchDecision | undefined>
  signal?: AbortSignal
  abortListener?: () => void
}

type ApprovalRegistration = Pick<PendingApproval, 'sessionId' | 'contextId' | 'toolCallId' | 'presentation'>
type PendingApprovalRegistration = Omit<PendingApproval, 'abortListener' | 'presentation' | 'anchorMessageId'> & {
  presentation?: PendingApproval['presentation']
}

export type RegisteredApproval = {
  approvalId: string
  sessionId: string
  contextId?: string
  toolCallId: string
  toolName: string
  input: Record<string, unknown>
  canonicalTool?: CanonicalToolCall
  commandPolicy?: CommandApprovalDetails
  presentation: PendingApproval['presentation']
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
  private readonly _onRegistered = new Emitter<RegisteredApproval>()
  private readonly _onAborted = new Emitter<AbortedApproval>()
  private readonly _onAutoResolved = new Emitter<ResolvedApproval>()
  private readonly _onSessionChanged = new Emitter<string>()
  private readonly _onDispatched = new Emitter<ResolvedApproval>()

  public readonly onRegistered: Event<RegisteredApproval> = this._onRegistered.event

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

  /** Fired whenever a session gains or loses a pending approval. */
  public readonly onSessionChanged: Event<string> = this._onSessionChanged.event

  /**
   * Fired once whenever a pending approval is settled via `dispatch()`, including direct user
   * responses from side panes or remote access.
   */
  public readonly onDispatched: Event<ResolvedApproval> = this._onDispatched.event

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

    const stored: PendingApproval = { ...entry, presentation: entry.presentation ?? 'stream' }
    if (signal) {
      const abortListener = () => this.cancel([approvalId], 'aborted')
      stored.abortListener = abortListener
      signal.addEventListener('abort', abortListener, { once: true })
    }

    this.pending.set(approvalId, stored)
    this._onRegistered.fire({
      approvalId,
      sessionId: stored.sessionId,
      contextId: stored.contextId,
      toolCallId: stored.toolCallId,
      toolName: stored.toolName,
      input: stored.originalInput,
      ...(stored.canonicalTool ? { canonicalTool: stored.canonicalTool } : {}),
      ...(stored.commandPolicy ? { commandPolicy: stored.commandPolicy } : {}),
      presentation: stored.presentation
    })
    this._onSessionChanged.fire(entry.sessionId)
    return true
  }

  /** Record the persisted assistant anchor message ID for a `presentation: 'message'` approval. */
  setAnchorMessageId(approvalId: string, anchorMessageId: string): void {
    const entry = this.pending.get(approvalId)
    if (entry) entry.anchorMessageId = anchorMessageId
  }

  getAnchorMessageId(approvalId: string): string | undefined {
    return this.pending.get(approvalId)?.anchorMessageId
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

  listForSession(sessionId: string) {
    return [...this.pending.values()]
      .filter((entry) => entry.sessionId === sessionId)
      .map((entry) => ({
        approvalId: entry.approvalId,
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        input: entry.originalInput,
        presentation: entry.presentation,
        ...(entry.canonicalTool ? { canonicalTool: entry.canonicalTool } : {})
      }))
  }

  /** Returns `undefined` for unknown ids (already dispatched / session expired). */
  dispatch(approvalId: string, decision: DispatchDecision): ApprovalRegistration | undefined {
    const entry = this.pending.get(approvalId)
    if (!entry) return undefined
    this.pending.delete(approvalId)
    this.detachAbort(entry)
    this._onSessionChanged.fire(entry.sessionId)
    entry.resolve(decision)
    const registration: ApprovalRegistration = {
      sessionId: entry.sessionId,
      contextId: entry.contextId,
      toolCallId: entry.toolCallId,
      presentation: entry.presentation
    }
    this._onDispatched.fire({ ...registration, approvalId, decision })
    return registration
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

  listSessionIds(): ReadonlySet<string> {
    return new Set([...this.pending.values()].map((entry) => entry.sessionId))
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
      const registration = this.dispatch(approvalId, { approved: false, reason })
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
