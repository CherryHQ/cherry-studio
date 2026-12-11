import { randomUUID } from 'node:crypto'

import type { UIMessageChunk } from 'ai'

import { application } from '@application'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import {
  startAgentSessionRun,
  type StartAgentSessionRunResult,
  type StreamDoneResult,
  type StreamErrorResult,
  type StreamListener,
  type StreamPausedResult
} from '@main/ai/streamManager'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type {
  MultiModelForkBranchState,
  MultiModelForkRunEvent,
  MultiModelForkRunSnapshot,
  MultiModelForkRunStatus
} from '@shared/ai/multiModelFork'
import type { CherryMessagePart } from '@shared/data/types/message'
import { parseUniqueModelId, type ServiceTierSelection, type UniqueModelId } from '@shared/data/types/model'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'
import { isGatewayRoutableModel } from '@shared/utils/model'

import type { AgentSessionForkOptions } from './AgentSessionForkOperations'

export interface MultiModelForkSourceSession {
  id: string
  agentId: string | null
  name: string
  workspace: {
    id: string
    type: 'user' | 'system'
  }
}

export interface MultiModelForkSchedulerPorts {
  getSourceSession(sessionId: string): MultiModelForkSourceSession | null
  resolveHeadMessageId(sessionId: string): string | null
  validateTargetModel(modelId: UniqueModelId): { displayName: string }
  forkSession(sourceSessionId: string, messageId: string, options: AgentSessionForkOptions): Promise<string>
  createSiblingSession(sourceSession: MultiModelForkSourceSession, modelId: UniqueModelId, name: string): string
  startBranchTurn(input: {
    sessionId: string
    userParts: CherryMessagePart[]
    listeners: StreamListener[]
    reasoningEffort?: ReasoningEffortOption
    serviceTier?: ServiceTierSelection
    fastMode?: boolean
  }): Promise<StartAgentSessionRunResult>
  abortBranchTurn(sessionId: string, reason: string): Promise<void> | void
  onActivityChanged?: () => void
}

export interface StartMultiModelForkRunInput {
  sourceSessionId: string
  /** Committed checkpoint to fork from. Omit to auto-resolve the session head or open sibling sessions on Turn 1. */
  anchorMessageId?: string | null
  models: readonly UniqueModelId[]
  userParts: CherryMessagePart[]
  maxConcurrency?: number
  reasoningEffort?: ReasoningEffortOption
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
  onEvent?: (event: MultiModelForkRunEvent) => void
}

export interface MultiModelForkRunHandle {
  readonly runId: string
  readonly completion: Promise<MultiModelForkRunSnapshot>
  snapshot(): MultiModelForkRunSnapshot
  cancelBranch(target: { index: number } | { sessionId: string }): Promise<boolean>
  cancelRun(): Promise<void>
}

interface InternalBranch {
  state: MultiModelForkBranchState
  displayName: string
  controller: AbortController
  settled: boolean
}

interface ActiveRun {
  runId: string
  sourceSessionId: string
  anchorMessageId: string | null
  createdAt: number
  finishedAt?: number
  cancelled: boolean
  controller: AbortController
  branches: InternalBranch[]
  emit: (event: MultiModelForkRunEvent) => void
  completion: Promise<MultiModelForkRunSnapshot>
}

function extractTextFromParts(parts: readonly CherryMessagePart[] | undefined): string {
  if (!parts?.length) return ''
  let text = ''
  for (const part of parts) {
    if (part.type === 'text' && typeof part.text === 'string') {
      text += part.text
    }
  }
  return text
}

function recordSavedMessageId(branch: InternalBranch, persistence: StreamDoneResult['persistence']): void {
  if (persistence?.status === 'saved') {
    branch.state.assistantMessageId = persistence.message.messageId
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function cloneSnapshot(run: ActiveRun, statusOverride?: MultiModelForkRunStatus): MultiModelForkRunSnapshot {
  const status: MultiModelForkRunStatus =
    statusOverride ??
    (run.cancelled
      ? 'aborted'
      : run.finishedAt !== undefined
        ? run.branches.some((branch) => branch.state.status === 'error')
          ? 'partial_error'
          : 'completed'
        : 'running')
  return {
    runId: run.runId,
    sourceSessionId: run.sourceSessionId,
    anchorMessageId: run.anchorMessageId,
    status,
    branches: run.branches.map((branch) => ({ ...branch.state })),
    createdAt: run.createdAt,
    ...(run.finishedAt !== undefined && { finishedAt: run.finishedAt })
  }
}

export function createDefaultMultiModelForkPorts(
  forkSession: (sourceSessionId: string, messageId: string, options: AgentSessionForkOptions) => Promise<string>,
  onActivityChanged?: () => void
): MultiModelForkSchedulerPorts {
  return {
    getSourceSession(sessionId) {
      try {
        const session = agentSessionService.getById(sessionId)
        return {
          id: session.id,
          agentId: session.agentId,
          name: session.name,
          workspace: { id: session.workspace.id, type: session.workspace.type }
        }
      } catch {
        return null
      }
    },
    resolveHeadMessageId(sessionId) {
      if (!agentSessionMessageService.hasSessionMessages(sessionId)) return null
      return agentSessionMessageService.captureHead(sessionId)
    },
    validateTargetModel(modelId) {
      const parsed = parseUniqueModelId(modelId)
      const provider = providerService.getByProviderId(parsed.providerId)
      const model = modelService.getByKey(parsed.providerId, parsed.modelId)
      if (!provider.isEnabled || !model.isEnabled || !isGatewayRoutableModel(model, provider)) {
        throw new Error(`Target model is disabled or not routable: ${modelId}`)
      }
      return { displayName: model.name || parsed.modelId }
    },
    forkSession,
    createSiblingSession(sourceSession, modelId, name) {
      if (!sourceSession.agentId) {
        throw new Error(`Source session ${sourceSession.id} has no agent`)
      }
      const created = agentSessionService.create({
        agentId: sourceSession.agentId,
        name,
        model: modelId,
        workspace:
          sourceSession.workspace.type === 'system'
            ? { type: 'system' }
            : { type: 'user', workspaceId: sourceSession.workspace.id }
      })
      return created.id
    },
    startBranchTurn: (input) => startAgentSessionRun(input),
    abortBranchTurn: (sessionId, reason) => {
      application.get('AiStreamManager').abort(buildAgentSessionTopicId(sessionId), reason)
    },
    onActivityChanged
  }
}

/** Coordinates parallel native forks and bounded-concurrency model runs from one anchor. */
export class MultiModelForkScheduler {
  private readonly activeRuns = new Map<string, ActiveRun>()

  constructor(private readonly ports: MultiModelForkSchedulerPorts) {}

  get activeCount(): number {
    return this.activeRuns.size
  }

  getRun(runId: string): MultiModelForkRunSnapshot | undefined {
    const run = this.activeRuns.get(runId)
    return run ? cloneSnapshot(run) : undefined
  }

  listRuns(sourceSessionId?: string): MultiModelForkRunSnapshot[] {
    const snapshots: MultiModelForkRunSnapshot[] = []
    for (const run of this.activeRuns.values()) {
      if (!sourceSessionId || run.sourceSessionId === sourceSessionId) {
        snapshots.push(cloneSnapshot(run))
      }
    }
    return snapshots
  }

  pendingEntries(): Array<{ sourceSessionId: string; promise: Promise<MultiModelForkRunSnapshot> }> {
    return [...this.activeRuns.values()].map((run) => ({
      sourceSessionId: run.sourceSessionId,
      promise: run.completion
    }))
  }

  async start(input: StartMultiModelForkRunInput): Promise<MultiModelForkRunHandle> {
    if (input.models.length === 0) {
      throw new Error('Multi-model fork requires at least one target model')
    }
    if (new Set(input.models).size !== input.models.length) {
      throw new Error('Multi-model fork requires distinct target models')
    }

    const sourceSession = this.ports.getSourceSession(input.sourceSessionId)
    if (!sourceSession || !sourceSession.agentId) {
      throw new Error(`Source session is missing or has no agent: ${input.sourceSessionId}`)
    }

    const modelInfos = input.models.map((modelId) => ({
      modelId,
      ...this.ports.validateTargetModel(modelId)
    }))

    const anchorMessageId =
      input.anchorMessageId !== undefined ? input.anchorMessageId : this.ports.resolveHeadMessageId(sourceSession.id)

    const runId = randomUUID()
    const createdAt = Date.now()
    const emit = (event: MultiModelForkRunEvent): void => {
      try {
        input.onEvent?.(event)
      } catch {
        // Observer errors must never derail concurrent model branches.
      }
    }

    const runController = new AbortController()
    const branches: InternalBranch[] = modelInfos.map(({ modelId, displayName }, index) => ({
      state: { index, modelId, status: 'queued' },
      displayName,
      controller: new AbortController(),
      settled: false
    }))

    let resolveCompletion!: (snapshot: MultiModelForkRunSnapshot) => void
    const completion = new Promise<MultiModelForkRunSnapshot>((resolve) => {
      resolveCompletion = resolve
    })

    const run: ActiveRun = {
      runId,
      sourceSessionId: sourceSession.id,
      anchorMessageId,
      createdAt,
      cancelled: false,
      controller: runController,
      branches,
      emit,
      completion
    }

    this.activeRuns.set(runId, run)
    this.ports.onActivityChanged?.()
    emit({ type: 'run-started', runId, snapshot: cloneSnapshot(run, 'running') })

    const concurrency = Math.max(1, Math.min(input.maxConcurrency ?? branches.length, branches.length))
    let nextIndex = 0
    const worker = async (): Promise<void> => {
      while (!runController.signal.aborted) {
        const index = nextIndex
        if (index >= branches.length) return
        nextIndex += 1
        await this.executeBranch(run, sourceSession, branches[index], input)
      }
    }

    void Promise.all(Array.from({ length: concurrency }, () => worker())).finally(() => {
      for (const branch of run.branches) {
        if (!branch.settled) {
          this.settleBranch(run, branch, 'aborted')
        }
      }
      run.finishedAt = Date.now()
      const finalSnapshot = cloneSnapshot(run)
      this.activeRuns.delete(runId)
      this.ports.onActivityChanged?.()
      emit({ type: 'run-completed', runId, snapshot: finalSnapshot })
      resolveCompletion(finalSnapshot)
    })

    return {
      runId,
      completion,
      snapshot: () => cloneSnapshot(run),
      cancelBranch: (target) => this.cancelBranch(runId, target),
      cancelRun: async () => {
        await this.cancelRun(runId)
      }
    }
  }

  async cancelBranch(runId: string, target: { index: number } | { sessionId: string }): Promise<boolean> {
    const run = this.activeRuns.get(runId)
    if (!run) return false
    const branch =
      'index' in target
        ? run.branches[target.index]
        : run.branches.find((candidate) => candidate.state.sessionId === target.sessionId)
    if (!branch || branch.settled) return false

    branch.controller.abort(new Error('Multi-model branch cancelled'))
    if (branch.state.status === 'queued') {
      this.settleBranch(run, branch, 'aborted')
    } else if (branch.state.status === 'running' && branch.state.sessionId) {
      await Promise.resolve(this.ports.abortBranchTurn(branch.state.sessionId, 'multi-model-branch-cancelled'))
    }
    return true
  }

  async cancelRun(runId: string): Promise<boolean> {
    const run = this.activeRuns.get(runId)
    if (!run) return false
    run.cancelled = true
    run.controller.abort(new Error('Multi-model run cancelled'))
    const aborts: Promise<void>[] = []
    for (const branch of run.branches) {
      if (branch.settled) continue
      branch.controller.abort(new Error('Multi-model run cancelled'))
      if (branch.state.status === 'queued') {
        this.settleBranch(run, branch, 'aborted')
      } else if (branch.state.status === 'running' && branch.state.sessionId) {
        aborts.push(Promise.resolve(this.ports.abortBranchTurn(branch.state.sessionId, 'multi-model-run-cancelled')))
      }
    }
    await Promise.allSettled(aborts)
    await run.completion
    return true
  }

  async cancelAll(sourceSessionId?: string): Promise<void> {
    const targets = [...this.activeRuns.values()].filter(
      (run) => !sourceSessionId || run.sourceSessionId === sourceSessionId
    )
    await Promise.allSettled(targets.map((run) => this.cancelRun(run.runId)))
  }

  private settleBranch(
    run: ActiveRun,
    branch: InternalBranch,
    status: 'completed' | 'error' | 'aborted',
    patch?: { replyText?: string; error?: string }
  ): void {
    if (branch.settled) return
    branch.settled = true
    branch.state.status = status
    branch.state.finishedAt = Date.now()
    if (patch?.replyText !== undefined) branch.state.replyText = patch.replyText
    if (patch?.error !== undefined) branch.state.error = patch.error
    run.emit({
      type: 'branch-settled',
      runId: run.runId,
      index: branch.state.index,
      modelId: branch.state.modelId,
      ...(branch.state.sessionId !== undefined && { sessionId: branch.state.sessionId }),
      status,
      ...(branch.state.replyText !== undefined && { replyText: branch.state.replyText }),
      ...(branch.state.error !== undefined && { error: branch.state.error })
    })
  }

  private async executeBranch(
    run: ActiveRun,
    sourceSession: MultiModelForkSourceSession,
    branch: InternalBranch,
    input: StartMultiModelForkRunInput
  ): Promise<void> {
    if (branch.controller.signal.aborted || run.controller.signal.aborted || branch.settled) {
      this.settleBranch(run, branch, 'aborted')
      return
    }

    branch.state.status = 'forking'
    branch.state.startedAt = Date.now()
    const branchName = `${sourceSession.name} · ${branch.displayName}`

    let branchSessionId: string
    try {
      branchSessionId = run.anchorMessageId
        ? await this.ports.forkSession(sourceSession.id, run.anchorMessageId, {
            model: branch.state.modelId,
            name: branchName,
            distinct: true
          })
        : this.ports.createSiblingSession(sourceSession, branch.state.modelId, branchName)
    } catch (error) {
      if (branch.controller.signal.aborted || run.controller.signal.aborted) {
        this.settleBranch(run, branch, 'aborted')
      } else {
        this.settleBranch(run, branch, 'error', { error: errorMessage(error) })
      }
      return
    }

    branch.state.sessionId = branchSessionId
    run.emit({
      type: 'branch-forked',
      runId: run.runId,
      index: branch.state.index,
      modelId: branch.state.modelId,
      sessionId: branchSessionId
    })

    if (branch.controller.signal.aborted || run.controller.signal.aborted) {
      this.settleBranch(run, branch, 'aborted')
      return
    }

    await this.streamBranchTurn(run, branch, branchSessionId, input)
  }

  private async streamBranchTurn(
    run: ActiveRun,
    branch: InternalBranch,
    branchSessionId: string,
    input: StartMultiModelForkRunInput
  ): Promise<void> {
    let streamedText = ''
    let listenerAlive = true
    let resolveTurn!: () => void
    const turnDone = new Promise<void>((resolve) => {
      resolveTurn = resolve
    })

    const settleFromTurn = (
      status: 'completed' | 'error' | 'aborted',
      patch?: { replyText?: string; error?: string }
    ): void => {
      listenerAlive = false
      this.settleBranch(run, branch, status, patch)
      resolveTurn()
    }

    const listener: StreamListener = {
      id: `multi-model-fork:${run.runId}:${branch.state.index}`,
      onChunk(chunk: UIMessageChunk) {
        if (chunk.type === 'text-delta' && typeof chunk.delta === 'string') {
          streamedText += chunk.delta
        }
        run.emit({
          type: 'branch-chunk',
          runId: run.runId,
          index: branch.state.index,
          modelId: branch.state.modelId,
          sessionId: branchSessionId,
          chunk
        })
      },
      onDone(result: StreamDoneResult) {
        recordSavedMessageId(branch, result.persistence)
        const finalText = extractTextFromParts(result.finalMessage?.parts) || streamedText
        if (branch.controller.signal.aborted || run.controller.signal.aborted) {
          settleFromTurn('aborted', finalText ? { replyText: finalText } : undefined)
          return
        }
        settleFromTurn('completed', { replyText: finalText })
      },
      onPaused(result: StreamPausedResult) {
        recordSavedMessageId(branch, result.persistence)
        const finalText = extractTextFromParts(result.finalMessage?.parts) || streamedText
        settleFromTurn('aborted', finalText ? { replyText: finalText } : undefined)
      },
      onError(result: StreamErrorResult, originalError?: unknown) {
        recordSavedMessageId(branch, result.persistence)
        const finalText = extractTextFromParts(result.finalMessage?.parts) || streamedText
        if (branch.controller.signal.aborted || run.controller.signal.aborted) {
          settleFromTurn('aborted', finalText ? { replyText: finalText } : undefined)
          return
        }
        const errText = result.error.message || (originalError ? errorMessage(originalError) : 'Branch stream error')
        settleFromTurn('error', { ...(finalText && { replyText: finalText }), error: errText })
      },
      isAlive: () => listenerAlive && !branch.settled
    }

    branch.state.status = 'running'
    run.emit({
      type: 'branch-started',
      runId: run.runId,
      index: branch.state.index,
      modelId: branch.state.modelId,
      sessionId: branchSessionId
    })

    const onAbort = (): void => {
      void Promise.resolve(
        this.ports.abortBranchTurn(
          branchSessionId,
          run.cancelled ? 'multi-model-run-cancelled' : 'multi-model-branch-cancelled'
        )
      )
    }
    branch.controller.signal.addEventListener('abort', onAbort, { once: true })

    try {
      const started = await this.ports.startBranchTurn({
        sessionId: branchSessionId,
        userParts: input.userParts,
        listeners: [listener],
        reasoningEffort: input.reasoningEffort,
        serviceTier: input.serviceTier,
        fastMode: input.fastMode
      })
      if (started.mode !== 'started') {
        settleFromTurn('error', { error: `Failed to start branch turn: ${started.reason}` })
        return
      }
      // Close the race window where cancellation fired while startBranchTurn was still starting.
      if (branch.controller.signal.aborted || run.controller.signal.aborted) {
        onAbort()
      }
      await turnDone
    } catch (error) {
      if (branch.controller.signal.aborted || run.controller.signal.aborted) {
        settleFromTurn('aborted')
      } else {
        settleFromTurn('error', { error: errorMessage(error) })
      }
    } finally {
      branch.controller.signal.removeEventListener('abort', onAbort)
    }
  }
}
