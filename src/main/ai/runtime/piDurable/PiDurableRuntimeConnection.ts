import { randomUUID } from 'node:crypto'

import type { ImageContent, Usage } from '@earendil-works/pi-ai'
import type { EntryId } from '@earendil-works/pi-durable'

import { application } from '@application'
import {
  hasProductInputId,
  isPartBatch,
  runtimeId,
  type Activity,
  type InputState,
  type Observation,
  type Subagent
} from '@cherrystudio/agent-runtime'
import type {
  BehaviorEvent,
  DurableFollowup,
  DurableObservation,
  PiDurableRuntime,
  PiDurableThreadHandle
} from '@cherrystudio/agent-runtime-pi-durable'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { AgentSessionEditError } from '@data/services/AgentSessionEditError'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { loggerService } from '@logger'
import { ChildThreadProjection } from '@main/ai/agentSession/ChildThreadProjection'
import { durableContextIdentity } from '@main/ai/agentSession/durableNativeContext'
import {
  prepareNativeSubmission,
  lookupNativeInput,
  applyNativeSubmissionResult,
  normalizeCompactionContentFilterError
} from '@main/ai/agentSession/nativeSubmission'
import { saveMessageWithDeferredToolMedia } from '@main/ai/agentSession/persistence/AgentSessionMessageWriter'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { ThreadProjection } from '@main/ai/agentSession/ThreadProjection'
import { wrapSteerReminder } from '@main/ai/steerReminder'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { t } from '@main/i18n'
import { terminalConversationId } from '@main/services/terminal/contracts'
import type { AgentSessionFollowupChange } from '@shared/ai/agentSessionFollowups'
import type { LocalAgentNotice } from '@shared/ai/localAgent'
import type { ModelSnapshot } from '@shared/data/types/message'
import { getKnowledgeBaseIdsFromParts } from '@shared/data/types/uiParts'
import type { RetryPartData } from '@shared/data/types/uiParts'
import { AsyncEventQueue } from '@shared/utils/async'

import { validateEditedInput } from '../../agentSession/editInput'
import { buildAgentUserContent } from '../agentUserContent'
import { PROMPT_SUGGESTION_INSTRUCTION } from '../promptSuggestion'
import type { RuntimeSlashCommand } from '../types'
import type {
  NativeRunCompletion,
  AgentRuntimeConnectInput,
  AgentRuntimeConnection,
  AgentRuntimeEvent,
  AgentRuntimeReconcileResult,
  AgentRuntimeTraceContext,
  AgentRuntimeCommand,
  FollowupEditOwner,
  AgentRuntimeInput,
  AgentRuntimeSendReceipt
} from '../types'
import { type UnavailableNativeContext, unavailableNativeContext } from '../types'
import { childTaskStatus } from './childTaskStatus'
import type { DurableBackend, DurableRoot } from './DurableBackend'
import { reserveClearedDurableContextTx, type prepareDurableBranch } from './durableContext'
import { localVisionInput } from './durableMediaExtension'
import { saveDurableRequest } from './durableRequest'
import { PiChildTasks } from './PiChildTasks'
import { expandPiSkillPrompt } from './piCommandCatalog'
import { PiInvalidConnectionSnapshotError } from './piConnectionSignature'
import { PiMessageMetadata } from './PiMessageMetadata'
import {
  isPiObservationError,
  PiObservationError,
  safeObservationLogText,
  type PiObservationFailureKind
} from './piObservationError'
import { PiTurnUsage } from './PiTurnUsage'

const logger = loggerService.withContext('PiDurableRuntimeConnection')

function projectRetryChange(
  previous: Activity['modelRetry'],
  current: Activity['modelRetry']
): RetryPartData | undefined {
  if (!current) return previous ? { state: 'settled' } : undefined
  if (
    previous?.modelId === current.modelId &&
    previous.attempt === current.attempt &&
    previous.reason === current.reason
  )
    return undefined
  return { ...current, state: 'retrying' }
}

/** Root access and its observed child projections borrow the backend owner. */
type DurableChildResource = {
  relation: Subagent
  handle: PiDurableThreadHandle
  projection: ChildThreadProjection
  through?: EntryId
  /** In-flight commands keep the native handle alive through admission. */
  pins: number
  finished: boolean
}

function isCompactCommand(text: string) {
  return /^\/compact(?:\s|$)/.test(text.trim())
}

function isClearCommand(text: string) {
  return /^\/clear(?:\s|$)/.test(text.trim())
}

export class PiDurableRuntimeConnection implements AgentRuntimeConnection {
  get contextId(): string | undefined {
    return this.context?.id
  }

  get durableThreadId(): string | undefined {
    return this.handle?.thread.id
  }

  get sessionId(): string {
    return this.input.sessionId
  }

  ownsRecoveryUsage(id: string): boolean {
    return this.access?.owner.ownsRecoveryUsage(id) ?? false
  }

  get isClosing(): boolean {
    return this.closing
  }

  readonly retainWhileIdle = true
  readonly retainOnStop = true
  readonly usageCapture = { owner: 'provider-calls' as const }
  readonly events = new AsyncEventQueue<AgentRuntimeEvent>()
  private runtime?: PiDurableRuntime
  private handle?: PiDurableThreadHandle
  private readonly slashCommands = new Set<string>()
  private observation?: Observation
  private context?: ReturnType<typeof prepareDurableBranch>
  private desktop?: DurableRoot['desktop']
  private access?: {
    owner: DurableBackend
    root: DurableRoot
    rebind(contextId: string): void
    release(flush: () => Promise<void>): Promise<void>
  }
  private closing = false
  private clearing = false
  private closePromise?: Promise<void>
  private active = false
  private modelRetry?: Activity['modelRetry']
  private sending = false
  private compacting = false
  private autonomous = false
  private failure?: unknown
  private stopGeneration = 0
  private admission: Promise<unknown> = Promise.resolve()
  private runEnded?: PromiseWithResolvers<void>
  private providerSessionId?: string
  private readonly turnUsage = new PiTurnUsage()
  private reconcileChain: Promise<unknown> = Promise.resolve()
  /** Resolvers for reconciles awaiting a full snapshot; fired when teardown begins. */
  private readonly retiringWaiters = new Set<() => void>()
  private readonly steers = new Set<string>()
  private readonly followupPromotions = new Map<string, { replyId?: string }>()
  /** Inputs submitted while native work ran; their placement is announced even with an outcome. */
  private readonly stagedFollowups = new Set<string>()
  private readonly queued = new Set<string>()
  /** Product inputs whose placement was announced; each placement starts its own reply once. */
  private readonly placed = new Set<string>()
  private readonly children = new Map<
    string,
    | { state: 'opening'; pending: Promise<DurableChildResource | undefined> }
    | { state: 'attached' | 'closing'; resource: DurableChildResource }
    | { state: 'releasing'; pending: Promise<void> }
  >()
  /** Archived child origins, with context IDs when previously attached in this connection. */
  private readonly releasedChildren = new Map<string, { id: string; origin: Subagent['origin']; contextId?: string }>()
  private readonly childTasks = new PiChildTasks(
    (id) => this.childOrigin(id),
    (event) => this.events.push(event)
  )
  private readonly adapter = new PiMessageMetadata((name) => this.desktop?.mcp.metadata.get(name))
  private retryUpdates: Promise<void> = Promise.resolve()
  private publishedBackground?: DurableObservation['backgroundResults']
  private publishedFollowups?: readonly DurableFollowup[]
  private projection?: ThreadProjection

  preparedFor(request: AgentRuntimeConnectInput): boolean {
    return this.input === request
  }

  bindInputs(callbacks: Pick<AgentRuntimeConnectInput, 'onSteerInjected'>): void {
    this.input.onSteerInjected = callbacks.onSteerInjected
  }

  constructor(
    private readonly input: AgentRuntimeConnectInput,
    access: NonNullable<PiDurableRuntimeConnection['access']>
  ) {
    this.access = access
  }

  async start(recoverChildren: readonly string[] = []): Promise<this | UnavailableNativeContext> {
    const { owner, root } = this.access!
    this.desktop = root.desktop
    this.context = root.context
    this.runtime = owner.runtime
    root.sink = this.createSink()
    const opened = await this.runtime.open({
      backendId: runtimeId(this.context.durableStoreId!),
      id: runtimeId(this.context.nativeThreadId!)
    })
    if (opened.status === 'rejected' && opened.error.code === 'not-found')
      return unavailableNativeContext(root.context, opened.error.message)
    if (opened.status !== 'confirmed') throw new Error(opened.error.message)
    this.handle = opened.value
    this.context = contexts.bindContext(this.context.id, this.handle.thread.id)
    const restored = this.handle.durable.followups()
    for (const { inputId } of restored) this.stagedFollowups.add(inputId)
    this.publishFollowups(restored, this.handle.durable.followupsPaused(), true)
    await saveDurableRequest(this.runtime, this.handle.thread.id, this.input)
    await this.handle.durable.configure(root.agent)
    this.providerSessionId = await this.handle.durable.providerSessionId()
    const observed = await this.handle.durable.observe(
      (batch) => this.onObservation(batch),
      Object.keys(this.context.projectionState?.root?.sources ?? {})
    )
    if (observed.status !== 'confirmed') throw new Error(observed.error.message)
    this.observation = observed.value
    await this.observation.drain()
    for (const child of recoverChildren)
      if (!(await this.observeChild(child))) throw new Error('Durable child archive is unavailable')
    await this.childResources()
    // Finish opening native observations before reclamation lets a queued shutdown proceed.
    await owner.reclaimRetired(root)
    this.events.push({ type: 'resume-token', token: this.handle.thread.id })
    return this
  }

  private createSink(): NonNullable<DurableRoot['sink']> {
    return {
      event: (event) => (event.type === 'error' ? this.fail(event.error) : this.events.push(event)),
      behavior: (event) => this.onBehavior(event),
      usage: (usage, sessionId, responseId, answeredModel) => {
        if (sessionId === this.providerSessionId) {
          if (responseId) this.events.push({ type: 'response-start', responseId })
          this.recordUsage(usage, answeredModel)
        }
      },
      retry: (event, sessionId) => this.onModelRetry(event, sessionId),
      followups: (queue, paused) => this.publishFollowups(queue, paused),
      placed: (inputId, promotion) => {
        if (!inputId) return
        if (promotion) {
          this.followupPromotions.set(inputId, promotion)
          if (promotion.replyId) this.steers.add(inputId)
          return
        }
        if (this.steers.has(inputId)) this.input.onSteerInjected?.([inputId])
      }
    }
  }

  private hasActiveChildren(): boolean {
    return (
      this.childTasks.running().length > 0 ||
      [...this.children.values()].some(
        (child) => child.state !== 'attached' || !child.resource.finished || child.resource.pins > 0
      )
    )
  }

  private hasActiveBackgroundWork(): boolean {
    return (
      this.publishedBackground !== undefined &&
      (this.publishedBackground.status !== 'confirmed' ||
        this.publishedBackground.value.active ||
        this.publishedBackground.value.pending.length > 0 ||
        this.publishedBackground.value.notification.length > 0)
    )
  }

  async predictPrompt(signal: AbortSignal): Promise<string> {
    if (!this.handle || this.closing) return ''
    return this.handle.durable.predictPrompt(PROMPT_SUGGESTION_INSTRUCTION, signal)
  }

  async executeCommand({ command, args, requestId, branchHead }: RuntimeSlashCommand) {
    return this.runSlashCommand(command.name, args, requestId, branchHead)
  }

  async runSlashCommand(name: string, args: string, requestId: string, branchHead: string) {
    const handle = this.handle
    if (!handle || this.closing || this.clearing) throw new Error('Durable slash command is unavailable')
    if (name === 'clear') return this.clearContext(requestId, branchHead)
    this.slashCommands.add(requestId)
    try {
      const context = await readSessionHistory(this.input.sessionId, branchHead, this.context?.id, true)
      if (context?.length && this.context) {
        const anchor = messages.getSessionMessage(this.input.sessionId, branchHead)
        const text = buildAgentUserContent({ ...anchor, delivery: undefined, data: { parts: context } })
        await handle.durable.seedReference(this.context.id, text)
        contexts.deliverHandoff(this.context.id)
      }
      const notice = await handle.durable.executeCommand({ name, args, inputId: runtimeId(requestId) })
      return { severity: notice.level, title: notice.text }
    } finally {
      this.slashCommands.delete(requestId)
    }
  }

  private async clearContext(requestId: string, branchHead: string): Promise<LocalAgentNotice> {
    const handle = this.handle
    const oldContext = this.context
    const runtime = this.runtime
    const access = this.access
    if (!handle || !oldContext?.durableStoreId || !runtime || !access || this.closing) {
      throw new Error('Durable slash command is unavailable')
    }
    const isBusy = () =>
      this.sending ||
      this.active ||
      this.compacting ||
      this.editingFollowups.size > 0 ||
      this.hasActiveChildren() ||
      this.hasActiveBackgroundWork()

    if (this.slashCommands.size > 0 || isBusy()) {
      return { severity: 'error', title: t('common.agent_clear_busy') }
    }

    const followups = handle.durable.followups()
    const paused = handle.durable.followupsPaused()
    if (followups.length > 0 && (!paused || followups.some((item) => item.editing === true))) {
      return { severity: 'error', title: t('common.agent_clear_busy') }
    }

    this.clearing = true
    this.slashCommands.add(requestId)
    try {
      if (followups.length > 0) {
        for (const item of followups) {
          const applied = await handle.durable.changeFollowups({ type: 'withdraw', inputId: item.inputId })
          if (!applied) return { severity: 'error', title: t('common.agent_clear_busy') }
          messages.discardStagedFollowup(this.input.sessionId, item.inputId, oldContext.id)
          this.acknowledgeFollowupProjection(oldContext.id, item.inputId)
        }
        await this.observation?.drain()
        if (
          this.closing ||
          this.handle !== handle ||
          isBusy() ||
          messages.captureHead(this.input.sessionId) !== branchHead
        ) {
          return { severity: 'error', title: t('common.agent_clear_busy') }
        }
      }

      if (await handle.durable.hasGoal()) {
        const goalRequestId = randomUUID()
        this.slashCommands.add(goalRequestId)
        try {
          await handle.durable.executeCommand({ name: 'goal', args: 'clear', inputId: runtimeId(goalRequestId) })
        } finally {
          this.slashCommands.delete(goalRequestId)
        }
      }

      for (const [key, child] of this.children) {
        if (child.state !== 'attached' || !child.resource.finished) continue
        await this.persistChild(child.resource)
        this.children.delete(key)
      }

      const nextContextId = randomUUID()
      const nextInput: AgentRuntimeConnectInput = { ...this.input, branchHead: undefined }
      const draftContext = {
        ...oldContext,
        id: nextContextId,
        nativeThreadId: null,
        status: 'pending' as const,
        handoffCutoffMessageId: null,
        handoffStatus: 'none' as const
      }
      const nextHost = await access.owner.prepare(nextInput, draftContext)
      const identity = await durableContextIdentity()
      const created = await runtime.create({
        ownership: { kind: 'ownerless' },
        agent: nextHost.agent,
        init: async (tx, id) => {
          const doc = await tx.doc(identity, id)
          doc.contextId = nextContextId
          access.owner.registerRootThread(runtimeId(String(id)), nextContextId)
        }
      })
      if (created.status !== 'confirmed') {
        await access.owner.retireRoot(nextHost)
        throw new Error(created.error.message)
      }

      const newHandle = created.value
      let boundary: { anchor: string; context: typeof oldContext }
      try {
        boundary = messages.persistContextBoundary(this.input.sessionId, branchHead, (tx, anchor) =>
          reserveClearedDurableContextTx(tx, {
            id: nextContextId,
            sessionId: this.input.sessionId,
            durableStoreId: oldContext.durableStoreId!,
            nativeThreadId: newHandle.thread.id,
            handoffCutoffMessageId: anchor
          })
        )
      } catch (error) {
        await newHandle.release()
        await access.owner.retireRoot(nextHost)
        throw error
      }

      try {
        const oldRoot = access.root
        oldRoot.sink = undefined
        await this.observation?.stop()
        this.observation = undefined

        this.projection = undefined
        this.modelRetry = undefined
        this.publishedBackground = undefined
        this.publishedFollowups = undefined
        this.steers.clear()
        this.followupPromotions.clear()
        this.stagedFollowups.clear()
        this.queued.clear()
        this.placed.clear()
        this.releasedChildren.clear()

        nextHost.context = boundary.context
        access.root = nextHost
        this.desktop = nextHost.desktop
        this.context = boundary.context
        this.handle = newHandle
        nextHost.sink = this.createSink()
        access.rebind(boundary.context.id)

        await saveDurableRequest(runtime, newHandle.thread.id, nextInput)
        this.providerSessionId = await newHandle.durable.providerSessionId()
        const observed = await newHandle.durable.observe((batch) => this.onObservation(batch), [])
        if (observed.status !== 'confirmed') throw new Error(observed.error.message)
        this.observation = observed.value
        await this.observation.drain()

        await handle.release()
        await access.owner.retireRoot(oldRoot)
        application.get('AgentTaskNotificationService').invalidateShellWakeups({
          conversationId: terminalConversationId.parse(this.input.sessionId),
          contextId: oldContext.id
        })
      } catch (error) {
        void this.close().catch((cause) =>
          logger.warn('Could not retire Durable connection after a context switch', { cause })
        )
        throw error
      }

      this.events.push({ type: 'followup-queue', queue: [], paused: false })
      this.events.push({ type: 'context-boundary', anchor: boundary.anchor })
      this.events.push({ type: 'resume-token', token: newHandle.thread.id })
      return { severity: 'info', title: t('common.agent_session_cleared') }
    } finally {
      this.clearing = false
      this.slashCommands.delete(requestId)
    }
  }

  async send(input: AgentRuntimeCommand): Promise<void | AgentRuntimeSendReceipt> {
    if (!this.handle || !this.context || this.closing || this.clearing)
      throw new Error('Durable runtime is unavailable')
    const stopGeneration = this.stopGeneration
    const expanded = await expandPiSkillPrompt(this.input.sessionId, input.message)
    const snapshot = this.desktop?.snapshot
    const { message, images } = await this.prepareLocalVisionInput(expanded)
    if (this.stopGeneration !== stopGeneration || this.closing) return
    const text = buildAgentUserContent(message)
    const manual = !input.systemReminder && !images.length && isCompactCommand(text)
    if (manual && this.sending) throw new Error('Durable cannot compact while native work is running')
    // Compaction is not an input run; the host holds input behind its compaction occupancy.
    if (this.compacting) throw new Error('Durable is compacting')
    // Input that arrives while native work runs waits in Durable's queue and joins the running turn.
    const running = this.sending
    this.sending = true
    // The host turn already owns input that starts new work; only a queued placement needs announcing.
    if (running) this.queued.add(input.message.id)
    else {
      this.placed.add(input.message.id)
      this.failure = undefined
      this.turnUsage.reset()
    }
    let thresholdReached = false
    if (!running && !manual && snapshot?.compactionPercent !== undefined && snapshot.model.contextWindow) {
      this.compacting = true
      const usage = await this.handle.contextUsage().catch(() => undefined)
      this.compacting = false
      const contextWindow = usage?.status === 'confirmed' ? usage.value.contextWindow : undefined
      thresholdReached =
        usage?.status === 'confirmed' &&
        !!usage.value.used &&
        contextWindow !== undefined &&
        contextWindow > 0 &&
        usage.value.used.tokens >= (contextWindow * snapshot.compactionPercent) / 100
    }
    if (manual || (thresholdReached && stopGeneration === this.stopGeneration && !this.closing)) {
      const trigger = manual ? 'manual' : 'auto'
      this.compacting = true
      this.events.push({ type: 'compaction-start', trigger })
      try {
        const compacted = await this.handle.durable.compact(
          manual ? text.trim().slice('/compact'.length).trim() || undefined : undefined
        )
        if (compacted.status !== 'confirmed') throw new Error(compacted.error.message)
        if (manual && !this.closing && !compacted.value.compacted)
          this.projection?.notice(t('common.agent_compaction_unchanged'))
        if (!this.closing)
          this.events.push({
            type: 'compaction-complete',
            ...(compacted.value.compacted && {
              anchor: {
                status: 'done',
                phase: 'agent-session',
                trigger,
                ...(compacted.value.summary && { summary: compacted.value.summary }),
                completedAt: new Date().toISOString()
              }
            })
          })
      } catch (error) {
        this.failure = normalizeCompactionContentFilterError(error, true)
      } finally {
        this.compacting = false
      }
      if (manual || this.failure || this.closing) {
        this.finishTurn()
        return
      }
    }
    // Stop can finish its native interrupt before this input reaches native admission.
    if (stopGeneration !== this.stopGeneration || this.closing) {
      this.placed.delete(input.message.id)
      this.finishTurn(undefined, true)
      return
    }
    try {
      return await this.submit(input, input.systemReminder ? wrapSteerReminder(text) : text, images)
    } catch (error) {
      if (!running) this.sending = false
      throw error
    }
  }

  lookupInput(contextId: string, inputId: string) {
    return lookupNativeInput(
      this.input.sessionId,
      contextId,
      inputId,
      this.runtime &&
        this.context && {
          backendId: this.context.durableStoreId!,
          lookupInput: this.runtime.lookupInput
        }
    )
  }

  async submitShellTaskContinuation(
    input: Parameters<NonNullable<AgentRuntimeConnection['submitShellTaskContinuation']>>[0]
  ) {
    const handle = this.handle
    if (!handle || this.closing || this.clearing) {
      return { status: 'rejected' as const, code: 'closed', message: 'Durable runtime is unavailable' }
    }
    if (this.sending || this.active || this.compacting) {
      return { status: 'busy' as const }
    }
    const result = await handle.durable.submitShellTask(input)
    if (result.status === 'admitted' || result.status === 'in_flight') {
      await this.observation?.drain()
    }
    return result
  }

  async lookupShellTaskContinuation(submissionId: string) {
    const handle = this.handle
    if (!handle || this.closing) {
      return { status: 'failed' as const, reason: 'closed' }
    }
    return handle.durable.lookupShellTask(submissionId)
  }

  get threadInput(): AgentRuntimeInput | undefined {
    const handle = this.handle
    if (!handle || this.closing) return
    const followUp = handle.input.followUp
    const submit =
      (kind: 'steer' | 'follow-up'): NonNullable<AgentRuntimeInput['submit']> =>
      async ({ inputId, message }) => {
        const native = kind === 'steer' ? handle.input.steer.submit : followUp?.submit
        const expanded = await expandPiSkillPrompt(this.input.sessionId, message)
        const text = buildAgentUserContent(expanded)
        if (
          !native ||
          this.closing ||
          this.clearing ||
          this.compacting ||
          this.handle !== handle ||
          (kind === 'steer' ? !this.active : !this.sending) ||
          isCompactCommand(text) ||
          isClearCommand(text)
        )
          return {
            status: 'rejected',
            inputId,
            error: { operation: kind, code: 'unavailable', message: 'Pi Durable cannot admit this input now' }
          }
        const { message: prompt, images } = await this.prepareLocalVisionInput(expanded)
        const acceptedText = buildAgentUserContent(prompt)
        const inputs = kind === 'steer' ? this.steers : this.queued
        inputs.add(inputId)
        const draft = {
          inputId,
          text: wrapSteerReminder(acceptedText),
          ...(images.length > 0 && { images })
        }
        const staged = kind === 'follow-up' && messages.isStagedFollowup(this.input.sessionId, inputId)
        if (staged) this.stagedFollowups.add(inputId)
        const submission = staged ? handle.durable.submitStagedFollowup(draft) : native(draft)
        this.admission = submission.catch(() => undefined)
        const result = await submission.catch((error: unknown) => ({
          status: 'unknown' as const,
          inputId,
          error: {
            operation: kind,
            code: 'missing-receipt',
            message: error instanceof Error ? error.message : String(error)
          }
        }))
        if (result.status === 'rejected' || result.status === 'unsupported') {
          inputs.delete(inputId)
          this.stagedFollowups.delete(inputId)
        }
        return result
      }
    return {
      steer: { whenIdle: 'reject', submit: submit('steer') },
      ...(followUp?.persistence === 'durable' && {
        followUp: { persistence: 'durable', submit: submit('follow-up') }
      })
    }
  }

  acknowledgeFollowupProjection(contextId: string, inputId: string): void {
    const runtime = this.runtime
    const threadId = this.handle?.thread.id
    if (
      !runtime ||
      !threadId ||
      this.context?.id !== contextId ||
      !this.stagedFollowups.has(inputId) ||
      messages.isStagedFollowup(this.input.sessionId, inputId)
    )
      return
    this.stagedFollowups.delete(inputId)
    void Promise.all([import('@cherrystudio/agent-runtime-pi-durable'), import('@earendil-works/chord/context')])
      .then(([{ acknowledgeFollowupProjections }, { BACKGROUND_CONTEXT }]) =>
        runtime.durable.commit((tx) => acknowledgeFollowupProjections(tx, [{ threadId, inputId }]), BACKGROUND_CONTEXT)
      )
      .catch((error: unknown) => logger.warn('Durable follow-up projection acknowledgement failed', { inputId, error }))
  }

  readonly compactWithInstructions = true as const

  get compact(): AgentRuntimeConnection['compact'] {
    const handle = this.handle
    if (!handle?.compact || this.closing || this.input.headless) return
    return async (instructions) => {
      if (this.sending || this.active || this.closing || this.clearing || this.compacting || this.handle !== handle)
        return {
          status: 'rejected',
          error: { operation: 'compact', code: 'busy', message: 'Pi Durable session is unavailable or busy' }
        }
      this.compacting = true
      try {
        return await handle.durable.compact(instructions)
      } finally {
        this.compacting = false
      }
    }
  }

  private publishFollowups(queue: readonly DurableFollowup[], paused: boolean, restored?: true): void {
    if (queue === this.publishedFollowups || (!queue.length && !this.publishedFollowups?.length)) return
    this.publishedFollowups = queue
    const steerIds = queue.flatMap(({ inputId, steering }) => (steering ? [inputId] : []))
    this.events.push({
      type: 'followup-queue',
      paused,
      ...(restored && { restored }),
      ...(steerIds.length && { steerIds }),
      queue: queue.flatMap(({ inputId, revision, steering, editing }) => {
        if (steering) return []
        if (messages.inputBinding(this.input.sessionId, inputId)?.contextId !== this.context?.id) return []
        const message = messages.getSessionMessage(this.input.sessionId, inputId)
        return message.delivery
          ? []
          : [{ id: inputId, revision, parts: message.data.parts ?? [], ...(editing && { editing }) }]
      })
    })
  }

  private readonly editingFollowups = new Set<string>()

  async changeFollowups(
    change: AgentSessionFollowupChange,
    activeRun?: { inputId: string; replyId: string },
    editor?: FollowupEditOwner
  ): Promise<boolean> {
    if (this.closing || this.clearing || !this.handle || !this.context) return false
    if (change.type === 'resume') return this.handle.durable.resumeFollowups()
    if (change.type === 'reorder') return this.handle.durable.changeFollowups(change)
    const context = this.context
    if (messages.inputBinding(this.input.sessionId, change.inputId)?.contextId !== context.id) return false
    const message = messages.getSessionMessage(this.input.sessionId, change.inputId)
    if (message.delivery || message.role !== 'user') return false
    if (change.type === 'withdraw') {
      const applied = await this.handle.durable.changeFollowups(change)
      if (applied) {
        messages.discardStagedFollowup(this.input.sessionId, change.inputId, context.id)
        this.acknowledgeFollowupProjection(context.id, change.inputId)
      }
      return applied
    }
    if (change.type === 'steer') {
      if (!activeRun || !this.active || this.compacting) return false
      return this.handle.durable.changeFollowups({
        ...change,
        activeInputId: activeRun.inputId,
        replyId: activeRun.replyId
      })
    }

    if (!editor) return false
    const hold = { token: change.token, owner: editor.id }
    if (change.type === 'begin-edit') {
      return this.handle.durable.changeFollowups({
        type: change.type,
        inputId: change.inputId,
        revision: change.revision,
        hold,
        isOwnerLive: editor.isLive
      })
    }
    if (change.type === 'cancel-edit')
      return this.handle.durable.changeFollowups({ type: change.type, inputId: change.inputId, hold })

    const { inputId, revision, parts } = change
    if (this.editingFollowups.has(inputId)) return false
    const boundKnowledgeBaseIds = agentService.getAgent(this.input.agentId)?.knowledgeBaseIds
    const before = resolveKnowledgeBaseScope(
      boundKnowledgeBaseIds,
      getKnowledgeBaseIdsFromParts(message.data.parts ?? [])
    )
    const after = resolveKnowledgeBaseScope(boundKnowledgeBaseIds, getKnowledgeBaseIdsFromParts(parts))
    if (before.length !== after.length || before.some((id, index) => after[index] !== id))
      throw new AgentSessionEditError('input_unsupported')
    const handle = this.handle
    this.editingFollowups.add(inputId)
    try {
      await validateEditedInput(parts)
      const prompt = await expandPiSkillPrompt(this.input.sessionId, {
        ...message,
        data: { ...message.data, parts }
      })
      if (this.closing || !messages.protectNativeFollowupFiles(this.input.sessionId, context.id, inputId, parts)) {
        return false
      }
      const edited = await handle.durable.changeFollowups({
        type: 'edit',
        inputId,
        revision,
        hold,
        content: wrapSteerReminder(buildAgentUserContent(prompt)),
        parts: JSON.stringify(parts)
      })
      if (edited) messages.applyNativeFollowupEdit(this.input.sessionId, context.id, inputId, parts)
      else messages.releaseNativeFollowupFiles(this.input.sessionId, inputId)
      return edited
    } finally {
      this.editingFollowups.delete(inputId)
    }
  }

  private async prepareLocalVisionInput(message: AgentRuntimeCommand['message']) {
    const snapshot = this.desktop?.snapshot
    return snapshot
      ? await localVisionInput(message, snapshot.model, snapshot.provider)
      : { message, images: [] as ImageContent[] }
  }

  private async submit(
    input: AgentRuntimeCommand,
    text: string,
    images: ImageContent[]
  ): Promise<AgentRuntimeSendReceipt | void> {
    let receipt: AgentRuntimeSendReceipt | undefined
    const submitted = (async () => {
      const handle = this.handle
      const send = handle?.durable.submitTurn
      if (!handle || !send) throw new Error('Pi Durable input operation is unavailable')
      if (input.context?.length) {
        const contextId = this.context!.id
        const contextText = buildAgentUserContent({ ...input.message, data: { parts: input.context } })
        if (input.contextMode === 'delta') {
          await handle.durable.syncDelta(`cherry.context-sync:${input.message.id}`, contextText)
        } else {
          const seeded = await handle.durable.seedReference(contextId, contextText)
          if (seeded === 'history-exists') receipt = { handoffSuppressed: true }
          contexts.deliverHandoff(contextId)
        }
      }
      const draft = prepareNativeSubmission(this.input.sessionId, input.message.id, this.context!.id, {
        text,
        parts: input.message.data.parts
      })
      return send(images.length > 0 ? { ...draft, images } : draft)
    })()
    this.admission = submitted.catch(() => undefined)
    const result = await submitted
    const admitted = applyNativeSubmissionResult(this.input.sessionId, this.context!.id, result)
    if (admitted) this.context = admitted
    if (result.status !== 'acknowledged') {
      throw new Error(result.error.message)
    }
    return receipt
  }

  async getContextUsage() {
    return this.handle
      ? this.handle.contextUsage()
      : {
          status: 'unknown' as const,
          error: { operation: 'contextUsage', code: 'not-connected', message: 'Runtime not connected' }
        }
  }

  private observationIdentity(): { backendId?: string; nativeThreadId?: string } {
    return {
      backendId: this.context?.durableStoreId ?? undefined,
      nativeThreadId: this.context?.nativeThreadId ?? this.handle?.thread.id ?? undefined
    }
  }

  private observationFailure(
    kind: PiObservationFailureKind,
    reason: string,
    causeMessage?: string
  ): PiObservationError {
    const failure = new PiObservationError({
      runtime: 'pi-durable',
      kind,
      reason,
      sessionId: this.input.sessionId,
      ...this.observationIdentity(),
      ...(causeMessage ? { causeMessage } : {})
    })
    logger.error('Pi durable observation interrupted', failure.toLogContext())
    return failure
  }

  private onObservation(batch: DurableObservation): void {
    const placements: string[] = []
    try {
      const initial = !this.projection
      this.projection ??= new ThreadProjection(
        this.handle!.thread,
        this.context!.id,
        (projection) => this.events.push({ type: 'message-projection', projection }),
        (message, _source, unchangedParts) => this.adapter.decorate(message, unchangedParts)
      )
      const { events } = batch
      const parts = isPartBatch(events)
      if (parts) {
        for (const event of events) {
          if (!this.projection.acceptPart(event, batch.live)) continue
          const part = this.adapter.decorateLive(event)
          this.events.push({ ...part, contextId: this.context!.id })
        }
      } else {
        for (const event of events) {
          if (event.type === 'context.changed') this.events.push({ type: 'context-usage', result: event.result })
          if (event.type === 'snapshot' && event.contextUsage)
            this.events.push({ type: 'context-usage', result: event.contextUsage })
          if (event.type === 'snapshot') {
            const nowActive = event.activity.state === 'active'
            if (nowActive && !this.sending && !this.closing) {
              // After reopen, Durable resumes a placed input that has no outcome yet; the started event names it.
              const recoveredInputId = batch.resumedInput
              if (recoveredInputId) {
                this.placed.add(recoveredInputId)
              } else {
                for (const input of event.inputs)
                  if (hasProductInputId(input) && input.facts.includes('placed') && !input.outcome)
                    this.captureInput(input, placements)
              }
              if (!placements.length)
                this.beginAutonomous(
                  batch.turnOrigin,
                  batch.shellTaskNotification?.toolCallIds ??
                    (batch.backgroundResults.status === 'confirmed'
                      ? batch.backgroundResults.value.notification
                      : undefined),
                  recoveredInputId,
                  batch.shellTaskNotification?.replyId
                )
            }
            this.active = nowActive
            this.observeSnapshotChildren(event.subagents, initial)
          } else if (event.type === 'activity.changed') this.active = event.activity.state === 'active'
          else if (event.type === 'input.changed') this.captureInput(event.input, placements)
          else if (event.type === 'subagent.upsert' && event.subagent.child) this.attachChild(event.subagent.child.id)
          else if (
            event.type === 'diagnostic' ||
            (event.type === 'gap' && !['overflow', 'mapping-reset'].includes(event.reason))
          )
            throw this.observationFailure(
              event.type === 'gap' ? 'gap' : 'diagnostic',
              event.type === 'gap' ? event.reason : event.error.message,
              event.type === 'gap' ? undefined : event.error.message
            )
          else if (event.type === 'closed' && event.reason !== 'shutdown' && !this.closing)
            throw this.observationFailure('closed', event.reason)
          if (event.type === 'snapshot' || event.type === 'activity.changed') {
            const retry = projectRetryChange(this.modelRetry, event.activity.modelRetry)
            this.modelRetry = event.activity.modelRetry
            if (retry) this.events.push({ type: 'data-retry', id: 'retry', data: retry })
          }
        }
      }
      if (!parts) this.projection.accept({ ...batch, events })
      const completion = batch.completion
      const nativeRun = completion && { contextId: this.context!.id, inputs: completion.inputs }
      if (nativeRun && completion?.nextRunId !== undefined) this.events.push({ type: 'native-run-complete', nativeRun })
      // The answer before a placed input arrives in the same batch, so the boundary follows its projection.
      if (placements.length) {
        if (!this.sending) {
          this.sending = true
          this.failure = undefined
          this.turnUsage.reset()
        }
        this.events.push({ type: 'run-started', inputIds: placements })
      }
      for (const answer of batch.answers ?? []) {
        this.events.push({
          type: 'run-checkpoint',
          contextId: this.context!.id,
          inputId: answer.inputId,
          forkAnchor: {
            checkpoint: {
              runtime: 'pi-durable',
              backendId: this.context!.durableStoreId!,
              conversationId: this.handle!.thread.id,
              entryId: answer.entryId
            }
          }
        })
      }
      const results = batch.backgroundResults
      if (!parts || results !== this.publishedBackground) {
        this.publishedBackground = results
        this.events.push({
          type: 'background-results',
          result: results.status === 'confirmed' ? { status: 'confirmed', value: results.value.pending } : results
        })
        this.events.push({
          type: 'background-work-state',
          active: results.status !== 'confirmed' || results.value.active
        })
      }
      if (completion && nativeRun && completion.nextRunId === undefined && !this.compacting) {
        const aborted = nativeRun.inputs.some((input) => input.outcome === 'aborted')
        this.finishTurn(aborted ? undefined : completion.entryId, aborted, nativeRun)
      }
    } catch (error) {
      this.fail(
        isPiObservationError(error) || error instanceof Error
          ? error
          : this.observationFailure('diagnostic', 'unknown', String(error))
      )
    }
  }

  private beginAutonomous(
    turnOrigin: DurableObservation['turnOrigin'],
    sourceToolCallIds?: readonly string[],
    recoveredInputId?: string,
    targetReplyId?: string
  ) {
    this.sending = true
    this.autonomous = true
    this.failure = undefined
    this.turnUsage.reset()
    this.events.push({
      type: 'autonomous-turn-state',
      state: 'started',
      origin: turnOrigin ?? { kind: 'background-work' },
      sourceToolCallIds,
      ...(targetReplyId ? { targetReplyId } : {}),
      recoveredInputId
    })
  }

  private captureInput(input: InputState, placements?: string[]) {
    if (!hasProductInputId(input)) return
    const messageId = input.inputId
    const promotion = this.followupPromotions.get(messageId)
    this.events.push({ type: 'input-state', contextId: this.context!.id, input, ...(promotion && { promotion }) })
    if (input.facts.includes('placed')) {
      this.followupPromotions.delete(messageId)
      this.announcePlacement(messageId, input, placements)
    }
    // Durable never places an input again once it has an outcome.
    if (input.outcome) {
      this.queued.delete(messageId)
      this.placed.delete(messageId)
    }
  }

  private announcePlacement(messageId: string, input: InputState, placements?: string[]) {
    if (this.steers.delete(messageId)) {
      this.queued.delete(messageId)
      this.placed.add(messageId)
      this.events.push({ type: 'steer-boundary', inputIds: [messageId] })
      return
    }
    if (!placements || this.placed.has(messageId)) return
    // Without the outcome check, reopening would announce every historical input.
    if (!this.queued.delete(messageId) && input.outcome) return
    this.placed.add(messageId)
    placements.push(messageId)
  }

  private finishTurn(entryId?: string, aborted = false, nativeRun?: NativeRunCompletion) {
    if (this.closing || !this.sending) return
    this.sending = false
    this.events.push(
      this.failure
        ? { type: 'error', error: this.failure }
        : {
            type: 'turn-complete',
            ...(aborted && { status: 'paused' as const }),
            ...(nativeRun && { nativeRun }),
            ...(entryId && {
              forkAnchor: {
                checkpoint: {
                  runtime: 'pi-durable',
                  backendId: this.context!.durableStoreId!,
                  conversationId: this.handle!.thread.id,
                  entryId
                }
              }
            })
          }
    )
    if (this.autonomous) {
      this.autonomous = false
      this.events.push({ type: 'autonomous-turn-state', state: 'finished' })
    }
    this.runEnded?.resolve()
    this.runEnded = undefined
  }

  private onBehavior(event: BehaviorEvent) {
    if (event.type === 'subagents') {
      this.childTasks.showSubagents(event.views, !this.handle || event.thread === this.handle.thread.id)
    } else if (!this.handle || event.thread === this.handle.thread.id) {
      if (event.type === 'goal-status') this.events.push({ type: 'goal-status', status: event.status })
      if (event.type === 'goal-notice') {
        if (!this.slashCommands.has(event.requestKey)) this.projection?.notice(event.notice.text)
      }
    }
  }

  private observeSnapshotChildren(relations: readonly Subagent[] | undefined, initial: boolean) {
    for (const { child, origin } of relations ?? []) {
      if (!child) continue
      const key = this.childKey(child.id)
      if (this.children.has(key) || this.releasedChildren.has(key)) continue
      // Startup explicitly opens live children and pending archives. Later snapshots can repair a missed upsert.
      if (initial) {
        this.access!.owner.registerChild(child.id, this.context!.id)
        this.releasedChildren.set(key, { id: child.id, origin })
      } else this.attachChild(child.id)
    }
  }

  private attachChild(id: string) {
    void this.observeChild(id).catch((error) => logger.warn('Failed to observe Durable child', { id, error }))
  }

  private childKey(id: string): string {
    return JSON.stringify([this.context!.durableStoreId!, id])
  }

  private childOrigin(id: string) {
    const key = this.childKey(id)
    const child = this.children.get(key)
    return child && 'resource' in child ? child.resource.relation.origin : this.releasedChildren.get(key)?.origin
  }

  /** Releases a finished child so its history stops occupying memory; it reopens on demand. */
  private releaseFinishedChild(key: string): void {
    const child = this.children.get(key)
    if (this.closing || child?.state !== 'attached') return
    const { resource } = child
    if (!resource.finished || resource.pins > 0) return
    const pending = (async () => {
      try {
        await this.persistChild(resource)
        this.releasedChildren.set(key, {
          id: resource.relation.child!.id,
          origin: resource.relation.origin,
          contextId: resource.projection.context.id
        })
        this.children.delete(key)
      } catch (error) {
        // Keep the unflushed child for the close and reopen retries.
        this.children.set(key, { state: 'closing', resource })
        logger.error('Failed to release finished Durable child', { key, error })
      }
    })()
    this.children.set(key, { state: 'releasing', pending })
  }

  private async persistChild(resource: DurableChildResource) {
    await resource.projection.stop()
    if (resource.through && this.access)
      await this.access.owner.acknowledgeChild(
        this.access.root.context.durableStoreId!,
        resource.handle.thread.id,
        resource.through
      )
    await resource.handle.release()
  }

  private pinChild(resource: DurableChildResource): () => void {
    resource.pins++
    let pinned = true
    return () => {
      if (!pinned) return
      pinned = false
      resource.pins--
      this.releaseFinishedChild(this.childKey(resource.relation.child!.id))
    }
  }

  private async childResource(id: string): Promise<DurableChildResource | undefined> {
    const child = this.children.get(this.childKey(id))
    if (child?.state === 'releasing') return undefined
    return child?.state === 'opening' ? child.pending : child?.resource
  }

  private onModelRetry(event: RetryPartData, sessionId: string): void {
    this.retryUpdates = this.retryUpdates
      .then(async () => {
        if (this.closing) return
        if (sessionId === this.providerSessionId) {
          this.events.push({ type: 'data-retry', id: 'retry', data: event })
        } else {
          for (const child of await this.childResources()) {
            if ((await child.handle.durable.providerSessionId()) === sessionId) {
              child.projection.retry(event)
              break
            }
          }
        }
      })
      .catch((error) => logger.warn('Failed to project model retry status', { error }))
  }

  private async childResources(): Promise<DurableChildResource[]> {
    const resources: DurableChildResource[] = []
    for (const child of this.children.values()) {
      if (child.state === 'releasing') continue
      const resource = child.state === 'opening' ? await child.pending : child.resource
      if (resource) resources.push(resource)
    }
    return resources
  }

  private async observeChild(id: string, granted?: PiDurableThreadHandle): Promise<DurableChildResource | undefined> {
    const key = this.childKey(id)
    const existing = this.children.get(key)
    if (existing) {
      await granted?.release()
      if (existing.state === 'releasing') {
        await existing.pending
        return this.observeChild(id)
      }
      if (existing.state === 'closing') {
        await existing.resource.projection.stop()
        await existing.resource.handle.release()
        this.children.delete(key)
        return this.observeChild(id)
      }
      return existing.state === 'opening' ? existing.pending : existing.resource
    }
    if (!this.runtime) {
      await granted?.release()
      return undefined
    }
    let handle: PiDurableThreadHandle | undefined
    let resource: DurableChildResource | undefined
    const pending = Promise.resolve()
      .then(async () => {
        if (granted) handle = granted
        else {
          const opened = await this.runtime!.open({
            backendId: runtimeId(this.context!.durableStoreId!),
            id: runtimeId(id)
          })
          if (opened.status !== 'confirmed') throw new Error(opened.error.message)
          handle = opened.value
        }
        this.access!.owner.registerChild(handle.thread.id, this.context!.id)
        const relation = await handle.durable.relation()
        if (!relation?.origin) throw new Error('Native child creation origin is unavailable')
        const parent =
          relation.parent.id === this.handle?.thread.id ? undefined : await this.observeChild(relation.parent.id)
        const parentContext =
          parent?.projection.context ?? (relation.parent.id === this.handle?.thread.id ? this.context : undefined)
        if (!parentContext) throw new Error('Native child owner context is unavailable')
        const context = contexts.child(
          parentContext.id,
          id,
          relation.origin.toolCallId,
          relation.origin.description ?? id
        )
        const access = handle
        let modelRetry: Activity['modelRetry']
        const projection = new ChildThreadProjection(
          context,
          {
            ...access,
            observe: (sink) => {
              let initial = true
              return access.observe(async (event) => {
                try {
                  await sink(event)
                  if (event.type === 'snapshot' || event.type === 'activity.changed') {
                    const retry = projectRetryChange(modelRetry, event.activity.modelRetry)
                    modelRetry = event.activity.modelRetry
                    if (retry) projection.retry(retry)
                  }
                  if (event.type === 'subagent.upsert' && event.subagent.child)
                    void this.observeChild(event.subagent.child.id)
                  if (event.type === 'snapshot') {
                    this.observeSnapshotChildren(event.subagents, initial)
                    initial = false
                  }
                  // Run state and input outcomes change only with these events; streamed content does not.
                  if (
                    event.type === 'snapshot' ||
                    event.type === 'activity.changed' ||
                    event.type === 'input.changed'
                  ) {
                    if (this.closing) return
                    const state = await access.durable.runState()
                    this.childTasks.publish(id, state === 'running' ? 'in_progress' : childTaskStatus(state))
                    if (resource) {
                      resource.finished = state !== 'running' && state !== 'idle'
                      this.releaseFinishedChild(key)
                    }
                  }
                } catch (error) {
                  // Rethrowing would reach the backend error hook and close every root on it.
                  logger.warn('Durable child observation failed; resynchronizing', { id, error })
                  if (!this.closing)
                    void projection
                      .attach()
                      .catch((cause) => logger.warn('Durable child resync failed', { id, error: cause }))
                }
              })
            }
          },
          async () => {
            const archive = await access.archive()
            if (archive.status !== 'confirmed') throw new Error(archive.error.message)
            if (resource) resource.through = archive.value.through
            return archive.value
          },
          (message, _source, unchangedParts) => this.adapter.decorate(message, unchangedParts),
          (responseId, messageId) => this.events.push({ type: 'response-start', responseId, messageId }),
          (event) => this.adapter.decorateLive(event)
        )
        resource = { relation, handle: access, projection, pins: 0, finished: false }
        await projection.attach()
        this.releasedChildren.delete(key)
        this.children.set(key, { state: 'attached', resource })
        // Callers pin in their continuation; check afterwards so a reopened finished child is not released under them.
        setImmediate(() => this.releaseFinishedChild(key))
        this.childTasks.publish(id, this.childTasks.status(id) ?? 'in_progress')
        return resource
      })
      .catch(async (error) => {
        logger.error('Failed to observe Durable child', { id, error })
        if (resource) {
          try {
            await resource.projection.stop()
          } catch (flushError) {
            this.children.set(key, { state: 'closing', resource })
            logger.error('Failed to flush Durable child attachment', { id, error: flushError })
            return undefined
          }
        }
        await handle?.release()
        this.children.delete(key)
        return undefined
      })
    this.children.set(key, { state: 'opening', pending })
    return pending
  }

  async messageChild(contextId: string, text: string): Promise<void> {
    for (const child of [...this.children.values()]) if (child.state === 'releasing') await child.pending
    const released = [...this.releasedChildren.values()].find((child) => child.contextId === contextId)
    const child =
      (await this.childResources()).find((child) => child.projection.context.id === contextId) ??
      (await this.observeChild(released?.id ?? contexts.context(contextId).nativeThreadId!))
    const projection = child?.projection
    const handle = child?.handle
    if (!child || !handle || !projection || this.closing) throw new Error('Child native owner is unavailable')
    const unpin = this.pinChild(child)
    try {
      await this.submitChild(projection, handle, contextId, text)
    } finally {
      // The next run or input change decides again; a status read before this input must not release the child.
      child.finished = false
      unpin()
    }
  }

  private async submitChild(
    projection: ChildThreadProjection,
    handle: PiDurableThreadHandle,
    contextId: string,
    text: string
  ): Promise<void> {
    await projection.drain()
    const { sessionId } = projection.context
    const id = randomUUID()
    saveMessageWithDeferredToolMedia({
      sessionId,
      message: { id, role: 'user', data: { parts: [{ type: 'text', text }] } }
    })
    const draft = prepareNativeSubmission(sessionId, id, contextId)
    await projection.refresh()
    const [{ recoveryIndex }, { BACKGROUND_CONTEXT }] = await Promise.all([
      import('@cherrystudio/agent-runtime-pi-durable'),
      import('@earendil-works/chord/context')
    ])
    await this.runtime!.durable.commit(async (tx) => {
      ;(await tx.doc(recoveryIndex)).archives[handle.thread.id] = true
    }, BACKGROUND_CONTEXT)
    const result = await handle.input.steer.submit(draft)
    applyNativeSubmissionResult(sessionId, contextId, result)
    await projection.refresh()
    if (result.status !== 'acknowledged') throw new Error(result.error.message)
  }

  async stopTask(taskId: string): Promise<boolean> {
    const child = (await this.childResource(taskId))?.handle
    if (!child?.interrupt) return false
    const result = await child.interrupt()
    if (result.status !== 'confirmed') throw new Error(result.error.message)
    return true
  }

  async interrupt(): Promise<void> {
    this.stopGeneration++
    // The stop must name the turn of a submission that is still being admitted.
    await this.admission
    const ended = this.sending ? (this.runEnded ??= Promise.withResolvers<void>()).promise : undefined
    const requested = this.requestStop()
    void Promise.all([requested, ended]).then(
      () => this.events.push({ type: 'stop-confirmed' }),
      () => {}
    )
    await requested
  }

  private async requestStop(): Promise<void> {
    const result = await this.handle?.interrupt?.()
    if (result && result.status !== 'confirmed') throw new Error(result.error.message)
    // Native user stop leaves background children running; product Stop ends them too.
    for (const id of this.childTasks.running()) await this.stopTask(id)
  }

  refreshTraceContext(context: AgentRuntimeTraceContext) {
    this.input.trace = context
  }

  reconcile(input: Parameters<AgentRuntimeConnection['reconcile']>[0]): Promise<AgentRuntimeReconcileResult> {
    // Capture the live desktop/handle at call time: teardown may clear the
    // fields while this work is queued, and `finishClose` drains this chain
    // before releasing them, so captured references stay valid for the policy
    // update below (a released handle reports `permissionModeChanged` as a
    // rejected result rather than throwing).
    const desktop = this.desktop
    const handle = this.handle
    const runtime = this.runtime
    const work = this.reconcileChain.then(async (): Promise<AgentRuntimeReconcileResult> => {
      // Only a connection whose resources are already gone has nothing left
      // to reconcile. A retained failure — and a connection already tearing
      // down after an observation loss — must still reconcile live policy
      // first so disabled-tool/permission changes reach the backend before
      // the rebuild: when another connection keeps the same Durable store
      // open, background children can otherwise keep running with stale
      // policy. The failure/closing checks below still force the rebuild.
      // A retiring connection takes the policy-only path: its full snapshot
      // would be discarded by the rebuild, and `finishClose` drains this
      // chain inside the store-queue release, where the snapshot's
      // workspace skill discovery could block sibling sessions.
      if (!desktop || !handle) return 'rebuild'
      try {
        const nextInput = {
          ...this.input,
          ...input,
          headless: input.headless === true,
          permissionModeOverride: input.permissionModeOverride
        }
        const retiring = Boolean(this.failure || this.closing)
        let permissionChanged: boolean
        let signature: string | undefined
        if (retiring && desktop.applyLivePolicy) {
          permissionChanged = (await desktop.applyLivePolicy(nextInput, this.active)).permissionChanged
        } else {
          const fullReconcile = desktop.reconcile(nextInput, this.active)
          // A snapshot already in flight cannot be shortened: workspace
          // skill discovery may wait on a slow mount, and `finishClose`
          // drains this chain inside the store-queue release, so awaiting
          // it would stall sibling sessions sharing the store. Racing
          // retirement lets this reconcile apply live policy (a synchronous
          // agent-row read) and return `rebuild` promptly; the abandoned
          // snapshot is discarded by the desktop's policy epoch instead of
          // overwriting the policy applied here.
          let notifyRetiring!: () => void
          const retirement = new Promise<void>((resolve) => {
            notifyRetiring = resolve
          })
          this.retiringWaiters.add(notifyRetiring)
          try {
            const raced = await Promise.race([
              fullReconcile.then((full) => ({ full })),
              retirement.then(() => ({ full: undefined }))
            ])
            if (!raced.full) {
              // Observe a late rejection of the abandoned snapshot.
              void fullReconcile.catch(() => undefined)
              permissionChanged = desktop.applyLivePolicy
                ? (await desktop.applyLivePolicy(nextInput, this.active)).permissionChanged
                : false
              if (permissionChanged) {
                await handle.durable.permissionModeChanged()
                await toolApprovalRegistry.reevaluate(this.input.sessionId, this.context?.id)
              }
              return 'rebuild'
            }
            permissionChanged = raced.full.permissionChanged
            signature = raced.full.signature
          } finally {
            this.retiringWaiters.delete(notifyRetiring)
          }
        }
        if (permissionChanged) {
          await handle.durable.permissionModeChanged()
          await toolApprovalRegistry.reevaluate(this.input.sessionId, this.context?.id)
        }
        if (
          this.failure ||
          this.closing ||
          (signature !== undefined && signature !== desktop.snapshot.signature) ||
          (input.reasoningEffort ?? 'default') !== (this.input.reasoningEffort ?? 'default') ||
          (input.serviceTier ?? 'standard') !== (this.input.serviceTier ?? 'standard') ||
          Boolean(input.fastMode) !== Boolean(this.input.fastMode)
        )
          return 'rebuild'
        // Recovery treats an absent headless flag as unattended, so persist an explicit false too.
        if (
          nextInput.permissionModeOverride !== this.input.permissionModeOverride ||
          nextInput.headless !== this.input.headless
        ) {
          await saveDurableRequest(runtime!, handle.thread.id, nextInput)
          this.input.permissionModeOverride = nextInput.permissionModeOverride
          this.input.headless = nextInput.headless
        }
        return permissionChanged ? 'patched' : 'current'
      } catch (error) {
        if (error instanceof PiInvalidConnectionSnapshotError) return 'invalid'
        throw error
      }
    })
    this.reconcileChain = work.catch(() => undefined)
    return work
  }

  private recordUsage(usage: Usage, answeredModel: ModelSnapshot | undefined) {
    this.events.push({
      type: 'message-metadata',
      messageMetadata: { ...this.turnUsage.record(usage), ...(answeredModel && { answeredModel }) }
    })
  }

  private fail(error: unknown) {
    const failure =
      isPiObservationError(error) || error instanceof Error
        ? error
        : this.observationFailure('diagnostic', 'unknown', String(error))
    if (!isPiObservationError(failure)) {
      // Log a sanitized copy (same bounded safe-text path as
      // `PiObservationError.toLogContext`): a provider container message can
      // echo the submitted prompt in extra fields, which must not reach
      // rotating logs via the raw error. The retained failure below keeps
      // the original error for the turn/event path.
      const safeFailure = new Error(safeObservationLogText(failure.message))
      safeFailure.name = failure.name
      safeFailure.stack = failure.stack
      logger.error('Pi durable observation interrupted', {
        sessionId: this.input.sessionId,
        ...this.observationIdentity(),
        error: safeFailure
      })
    }
    // Retain the failure so `reconcile()` reports `rebuild`: the next turn
    // reconnects fresh instead of reusing this retired observation.
    this.failure = failure
    this.events.push({ type: 'error', error: failure })
    void this.close().catch((cause) => logger.error('Durable shutdown failed', { error: cause }))
  }

  async drainChildWrites(): Promise<void> {
    await this.runtime?.settled('writes')
    await this.observation?.drain()
    if (this.closing) {
      await this.closePromise
      return
    }
    for (const child of this.children.values()) if (child.state === 'releasing') await child.pending
    for (const child of await this.childResources()) await child.projection.drain()
    for (const child of this.children.values()) if (child.state === 'releasing') await child.pending
  }

  close(): Promise<void> {
    this.closing = true
    for (const notifyRetiring of this.retiringWaiters) notifyRetiring()
    return (this.closePromise ??= this.finishClose().catch((error) => {
      this.closePromise = undefined
      throw error
    }))
  }

  private async drainReconciles(): Promise<void> {
    let chain = this.reconcileChain
    await chain
    while (chain !== this.reconcileChain) {
      chain = this.reconcileChain
      await chain
    }
  }

  private async finishClose() {
    if (!this.access) {
      this.events.close()
      return
    }
    // No await before `access.release`: `close()` must enqueue the release
    // on the store queue synchronously, ahead of any sibling `connect()`
    // queued after it, so the sibling observes this closing connection (and
    // a stopping owner) and retry-closes it instead of opening beside a
    // half-released connection. Policy reconciles already queued (or queued
    // while teardown drains) are drained at the start of the flush below,
    // before approvals are aborted and the handle/desktop are released: in
    // a shared Durable store, surviving background work reads that approval
    // closure, so a disabled-tool/permission edit arriving during teardown
    // must reach it instead of being dropped by the rebuild that follows.
    await this.access.release(async () => {
      // A reconcile queued while the release waited on the store queue must
      // also land before approvals are aborted and the handle is released.
      await this.drainReconciles()
      toolApprovalRegistry.abort(this.input.sessionId, 'durable-access-closed', this.access!.root.context.id)
      await this.observation?.drain()
      for (const [key, entry] of this.children) {
        if (entry.state === 'releasing') await entry.pending
        // A release whose flush failed leaves the child closing for this loop to retry.
        const child = this.children.get(key)
        if (!child || child.state === 'releasing') continue
        const resource = child.state === 'opening' ? await child.pending : child.resource
        if (!resource) continue
        this.children.set(key, { state: 'closing', resource })
        await this.persistChild(resource)
        this.children.delete(key)
      }
      await this.observation?.stop()
      this.observation = undefined
      this.projection = undefined
      await this.handle?.release()
      this.handle = undefined
      this.access!.root.sink = undefined
    })
    this.access = undefined
    this.runtime = undefined
    this.desktop = undefined
    this.events.close()
  }
}
