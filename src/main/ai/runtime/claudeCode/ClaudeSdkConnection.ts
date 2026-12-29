import { fileURLToPath } from 'node:url'

import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ImageBlockParam } from '@anthropic-ai/sdk/resources/messages'

import { application } from '@application'
import {
  hasProductInputId,
  isLivePartInput,
  runtimeId,
  type Observation,
  type RuntimeMessage,
  type Subagent,
  type Thread
} from '@cherrystudio/agent-runtime'
import type {
  ClaudeCodeRuntime,
  ClaudeControl,
  ClaudeObservation,
  ClaudeThreadHandle
} from '@cherrystudio/agent-runtime-claude-code'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { modelService } from '@data/services/ModelService'
import { loggerService } from '@logger'
import { ChildThreadProjection } from '@main/ai/agentSession/ChildThreadProjection'
import {
  prepareNativeSubmission,
  lookupNativeInput,
  applyNativeSubmissionResult
} from '@main/ai/agentSession/nativeSubmission'
import { projectRuntimeMessage } from '@main/ai/agentSession/ThreadMessageProjection'
import { contextRuntimeBackendKey } from '@main/ai/agentSession/threadOwnership'
import { logAiFailure } from '@main/ai/errorReporting'
import { collectAssistantFileAttachments } from '@main/ai/messages/assistantFileAttachments'
import { collectFileAttachments, prepareChatMessages } from '@main/ai/messages/attachmentRouting'
import { materializeNativeFilePart } from '@main/ai/messages/fileProcessor'
import {
  appendAgentAttachmentPaths,
  extractAgentMessageText,
  withAgentContext,
  wrapAgentSessionDeliveryContent
} from '@main/ai/runtime/agentUserContent'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { wrapSteerReminder } from '@main/ai/steerReminder'
import { probeReadable } from '@main/utils/file'
import { AGENT_IMAGE_EXTS, AgentImageLimitError, resolveMaxAgentImages } from '@shared/ai/agentImageLimits'
import type { AgentSessionSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import type { LocalAgentNotice } from '@shared/ai/localAgent'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryUIMessage, FileUIPart } from '@shared/data/types/message'
import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import { isScheduledRunReportPart, readCherryMeta } from '@shared/data/types/uiParts'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'
import { AsyncEventQueue } from '@shared/utils/async'
import { parseDataUrl } from '@shared/utils/dataUrl'
import { imageExts } from '@shared/utils/file'
import { isVisionModel } from '@shared/utils/model'

import { LocalAgentSessionRestoreError } from '../LocalAgentSessionRestoreError'
import type {
  AgentRuntimeConnectInput,
  AgentRuntimeConnection,
  RuntimeSlashCommand,
  AgentRuntimeInput,
  AgentRuntimeEvent,
  AgentRuntimeReconcileResult,
  AgentRuntimeTraceContext,
  AgentRuntimeCommand,
  AgentSessionUsageCapture
} from '../types'
import type { ConsumedWarmQuery } from './ClaudeCodeWarmQueryManager'
import { ClaudeMessageMetadata } from './ClaudeMessageMetadata'
import { ClaudePromptSuggestion } from './ClaudePromptSuggestion'
import { toAgentRuntimeEvent } from './ClaudeRuntimeState'
import { classifyClaudeFailure } from './failureFacts'
import { ClaudeForkCheckpointSchema } from './forkCheckpoint'
import {
  restorePlacedImageInputs,
  settleCompletedImageInputs,
  toClaudeResultError,
  trackPlacedImageInput
} from './imageLimitAttribution'
import { canSalvageClaudeOutput } from './processExitDiagnostics'
import {
  createClaudeCodeProcessExitError,
  isClaudeCodeProcessFailure,
  type ClaudeCodeProcessDiagnostics
} from './processExitDiagnostics'
import { resolveClaudeConfigDirectory } from './queryOptions'
import { type ClaudeRefusalAttribution, readRefusalOriginalModel } from './refusalPresentation'
import { expandClaudeSkillChips } from './skillChips'
import type { McpToolDisplayMetadata, ToolApprovalEmitterHolder } from './types'

const logger = loggerService.withContext('ClaudeCodeRuntimeDriver')
const HOST_MANAGED_SLASH_COMMANDS = new Set(['effort', 'fast'])

function isHostManagedSlashCommand(command: AgentSessionSlashCommand): boolean {
  return HOST_MANAGED_SLASH_COMMANDS.has(command.name)
}

function isFastSlashCommand(input: AgentRuntimeCommand): boolean {
  const text = (input.message.data.parts ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trimStart()

  return /^\/fast(?:\s|$)/i.test(text)
}

type ClaudeChildResource = {
  relation?: Subagent
  handle: ClaudeThreadHandle
  projection: ChildThreadProjection
}

export abstract class ClaudeSdkConnection<
  T extends AgentRuntimeConnectInput = AgentRuntimeConnectInput
> implements AgentRuntimeConnection {
  get contextId(): string | undefined {
    return this.context?.id
  }

  private readonly promptSuggestion = new ClaudePromptSuggestion()
  protected readonly eventQueue = new AsyncEventQueue<AgentRuntimeEvent>()
  protected readonly abortController = new AbortController()
  private runtime?: ClaudeCodeRuntime
  protected handle?: ClaudeThreadHandle
  private readonly observations: Observation[] = []
  private readonly observationEnds: Promise<void>[] = []
  private nativeError?: unknown
  protected processDiagnostics?: ClaudeCodeProcessDiagnostics
  protected parkedQuery?: ConsumedWarmQuery
  private readonly rootContexts = new Map<string, ReturnType<typeof contexts.context>>()
  protected context?: ReturnType<typeof prepareClaudeBranch>
  private readonly children = new Map<
    string,
    | { state: 'opening'; pending: Promise<ClaudeChildResource | undefined> }
    | { state: 'attached' | 'closing'; resource: ClaudeChildResource }
  >()
  private readonly subagentParentToolCallIds = new Map<string, string>()
  private runActive = false
  private pendingSubmissions = 0
  // Submitted native-block counts keyed by native input id, consumed at the
  // terminal `result` for image-limit attribution (#20030). Placement is the
  // subset the native runtime reports as placed into the failing response.
  private readonly pendingImageInputs: Array<{ inputId: string; count: number }> = []
  private readonly placedImageInputs = new Set<string>()
  private hasPendingBackgroundResults = false
  private pendingAdmissionContextId?: string
  private slashCommand?: {
    requestId: string
    branchHead: string
    opened: boolean
    output?: string
    receipt: PromiseWithResolvers<LocalAgentNotice | void>
  }
  protected closing = false
  private closePromise?: Promise<void>
  /** Keep the effective child environment for native checkpoint capture. */
  protected spawnOptions?: Options
  /** Session-scoped: dispatches every message for the connection's lifetime, resetting per turn. */
  protected sdkModelId?: string
  protected approvalEmitter?: ToolApprovalEmitterHolder
  protected mcpToolMetadata?: Record<string, McpToolDisplayMetadata>
  protected refusalAttribution?: ClaudeRefusalAttribution
  private lastRefusalOriginalModel?: string
  protected resumeToken?: string
  private readonly currentSources = new Set<string>()

  protected assistantFileToolsEnabled = false
  private sessionTornDown = false

  protected _usageCapture?: AgentSessionUsageCapture

  readonly events = this.eventQueue
  get usageCapture(): AgentSessionUsageCapture | undefined {
    return this._usageCapture
  }

  constructor(
    protected readonly input: T,
    private readonly localAgentProtocol?: 'claude'
  ) {
    this.resumeToken = input.resumeToken
  }

  abstract reconcile(input: Parameters<AgentRuntimeConnection['reconcile']>[0]): Promise<AgentRuntimeReconcileResult>

  protected prepareContext(env: Options['env'], nativeId?: string, anchor?: string, opening = false, db?: DbOrTx) {
    return prepareClaudeBranch(this.input.sessionId, resolveClaudeConfigDirectory(env), nativeId, anchor, opening, db)
  }

  protected bindNativeContext(context: NonNullable<typeof this.context>, nativeId: string) {
    return contexts.bindContext(context.id, nativeId)
  }

  protected async startSdk(
    options: Options,
    context: ReturnType<typeof prepareClaudeBranch>,
    contextWindow?: { model: string; tokens: number },
    consumedWarmQuery?: ConsumedWarmQuery
  ): Promise<this> {
    this.context = context
    this.spawnOptions ??= options
    this.abortController.signal.throwIfAborted()
    const { createClaudeCodeRuntime } = await import('@cherrystudio/agent-runtime-claude-code')
    const { resume, cwd, ...nativeOptions } = options
    if (!cwd) throw new Error('Claude Code workspace is unavailable')
    const config = { ...nativeOptions, cwd }
    const runtimeBackendId = runtimeId<'backend'>(contextRuntimeBackendKey(this.context))
    this.runtime = createClaudeCodeRuntime({
      backendId: runtimeBackendId,
      configDir: resolveClaudeConfigDirectory(options.env),
      contextWindow,
      load: async () => config,
      onError: (error) => {
        this.nativeError = error
      }
    })
    const opened = resume
      ? await this.runtime.open({ backendId: runtimeBackendId, id: runtimeId(resume) })
      : await this.runtime.create(config)
    if (opened.status !== 'confirmed') {
      if (resume && opened.error.code === 'native-storage-missing')
        throw new LocalAgentSessionRestoreError(opened.error.message)
      throw new Error(opened.error.message)
    }
    this.handle = opened.value
    this.abortController.signal.throwIfAborted()
    this.bindApprovalEmitter()
    await this.observeRoot(this.handle)
    if (consumedWarmQuery && !consumedWarmQuery.processDiagnostics.exited)
      throw new Error('Prewarmed process has no exit barrier')
    const started = this.handle.claude.start(
      consumedWarmQuery && {
        query: consumedWarmQuery.warmQuery,
        exited: consumedWarmQuery.processDiagnostics.exited!
      }
    )
    if (started.status !== 'confirmed') throw new Error(started.error.message)
    this.parkedQuery = undefined
    return this
  }

  protected async prepareTraceEnv(): Promise<Record<string, string> | undefined> {
    if (!this.input.trace) return undefined
    return application.get('ClaudeCodeTraceBridgeService').prepareTrace(this.input.trace)
  }

  refreshTraceContext(context: AgentRuntimeTraceContext): void {
    application.get('ClaudeCodeTraceBridgeService').refreshTraceContext(context)
  }

  predictPrompt(signal: AbortSignal): Promise<string> {
    return this.promptSuggestion.read(signal)
  }

  async send(input: AgentRuntimeCommand): Promise<void> {
    this.promptSuggestion.clear()
    this.currentSources.clear()
    if (isFastSlashCommand(input)) {
      throw new Error('The /fast command is unavailable; use the host Fast control instead')
    }
    await this.checkInput()

    const sdkMessage = await this.prepareSdkUserMessage(input)
    if (this.closing) throw new Error('Claude session is unavailable')
    const contextId = this.context!.id
    const draft = prepareNativeSubmission(this.input.sessionId, input.message.id, contextId, {
      text: JSON.stringify(sdkMessage.message.content),
      parts: input.message.data.parts
    })
    const operation = this.handle?.claude.input?.followUp
    if (!operation) throw new Error('Claude follow-up is unavailable')
    this.pendingSubmissions++
    let result: Awaited<ReturnType<typeof operation.submit>>
    try {
      result = await operation.submit({ inputId: draft.inputId, content: sdkMessage.message.content })
    } finally {
      this.pendingSubmissions--
    }
    const admitted = applyNativeSubmissionResult(this.input.sessionId, contextId, result)
    if (result.status === 'acknowledged') {
      this.trackSubmittedImageCount(draft.inputId, sdkMessage.message.content)
      this.runActive = true
      if (admitted) {
        this.context = admitted
        if (this.pendingAdmissionContextId === contextId) this.pendingAdmissionContextId = undefined
      } else if (this.context?.id === contextId && this.context.status === 'pending') {
        this.pendingAdmissionContextId = contextId
      }
      return
    }
    throw new Error(result.error?.message ?? result.status)
  }

  // Record the native image blocks actually submitted so a provider
  // `result` rejection naming a cap can be attributed to this input (#20030).
  private trackSubmittedImageCount(inputId: string, content: SDKUserMessage['message']['content']): void {
    const count = Array.isArray(content) ? content.filter((part) => part.type === 'image').length : 0
    this.pendingImageInputs.push({ inputId, count })
  }

  private async prepareSdkUserMessage(input: AgentRuntimeCommand): Promise<SDKUserMessage> {
    const { message, context, systemReminder } = input
    const hasAdmitted = 'admittedMaxImages' in input
    const admittedMaxImages = hasAdmitted ? input.admittedMaxImages : undefined
    const promptMessage = this.localAgentProtocol
      ? message
      : await expandClaudeSkillChips(this.input.sessionId, message, this.spawnOptions?.skills)
    return toSdkUserMessage(withAgentContext(promptMessage, context), this.resumeToken, systemReminder, {
      supportsAttachmentReads: this.assistantFileToolsEnabled,
      supportsImages: !isUniqueModelId(this.input.modelId) || resolveModelImageSupport(this.input.modelId),
      maxImages: hasAdmitted
        ? admittedMaxImages
        : !isUniqueModelId(this.input.modelId)
          ? undefined
          : resolveModelImageLimit(this.input.modelId)
    })
  }

  private get isRunActive(): boolean {
    return this.runActive || this.pendingSubmissions > 0
  }

  isIdleForStop(): boolean {
    return (
      !!this.handle &&
      !this.closing &&
      !this.processDiagnostics?.terminalReason &&
      this.processDiagnostics?.exitCode === undefined &&
      !this.processDiagnostics?.exitSignal &&
      !this.isRunActive &&
      !this.slashCommand &&
      !this.hasPendingBackgroundResults &&
      !this.pendingAdmissionContextId &&
      !this.handle.claude.state().active
    )
  }

  async executeCommand({ command, args, requestId, branchHead }: RuntimeSlashCommand) {
    return this.runSlashCommand(command.name, args, requestId, branchHead)
  }

  async runSlashCommand(name: string, args: string, requestId: string, branchHead: string) {
    const executeCommand = this.handle?.claude.executeCommand
    if (!executeCommand || this.closing || this.isRunActive || this.slashCommand)
      throw new Error('Claude session is unavailable or busy')
    this.promptSuggestion.clear()
    this.currentSources.clear()
    const receipt = Promise.withResolvers<LocalAgentNotice | void>()
    const command = { requestId, branchHead, opened: false, receipt }
    this.slashCommand = command
    this.runActive = true
    try {
      void executeCommand({ inputId: runtimeId(requestId), name, args }).then((result) => {
        if (result.status !== 'acknowledged') receipt.reject(new Error(result.error?.message ?? result.status))
      }, receipt.reject)
      return await receipt.promise
    } finally {
      if (this.slashCommand === command) this.slashCommand = undefined
      this.runActive = false
    }
  }

  lookupInput(contextId: string, inputId: string) {
    return lookupNativeInput(
      this.input.sessionId,
      contextId,
      inputId,
      this.runtime &&
        this.context && {
          backendId: contextRuntimeBackendKey(this.context),
          lookupInput: this.runtime.lookupInput
        }
    )
  }

  get threadInput(): AgentRuntimeInput | undefined {
    const handle = this.handle
    const steer = handle?.claude.input?.steer
    if (!handle || !steer || this.closing || this.input.headless) return
    return {
      steer: {
        whenIdle: 'may-start',
        submit: async (steerInput) => {
          const { inputId, message, context, systemReminder } = steerInput
          const reject = (code: string, message: string) => ({
            status: 'rejected' as const,
            inputId,
            error: { operation: 'steer', code, message }
          })
          const epoch = this.interruptEpoch
          const canSteer = () => !this.closing && this.handle === handle
          if (!canSteer()) return reject('closed', 'Claude session is unavailable')
          try {
            await this.checkInput()
          } catch (error) {
            // The host queues a rejected steer as the next turn, which runs the check again.
            return reject('not-dispatched', error instanceof Error ? error.message : String(error))
          }
          let sdkMessage: SDKUserMessage
          try {
            sdkMessage = await this.prepareSdkUserMessage({
              message,
              context,
              systemReminder,
              ...('admittedMaxImages' in steerInput ? { admittedMaxImages: steerInput.admittedMaxImages } : {})
            })
          } catch (error) {
            return reject('not-dispatched', error instanceof Error ? error.message : String(error))
          }
          if (this.interruptEpoch !== epoch)
            return reject('cancelled-before-dispatch', 'Claude stopped before dispatching the input')
          if (!canSteer()) return reject('closed', 'Claude session is unavailable')
          this.promptSuggestion.clear()
          const submitted = await steer.submit({ inputId, content: sdkMessage.message.content })
          if (submitted.status === 'acknowledged') this.trackSubmittedImageCount(inputId, sdkMessage.message.content)
          return submitted
        }
      }
    }
  }

  readonly compactWithInstructions = true as const

  get compact() {
    const compact = this.handle?.compact
    if (!compact || this.closing || this.input.headless) return
    return (instructions?: string) => {
      this.promptSuggestion.clear()
      return compact(instructions)
    }
  }

  private interruptEpoch = 0

  async getContextUsage() {
    return this.handle
      ? this.handle.contextUsage()
      : {
          status: 'unknown' as const,
          error: { operation: 'contextUsage', code: 'not-connected', message: 'Runtime not connected' }
        }
  }

  async getSupportedCommands(refresh?: boolean): Promise<AgentSessionSlashCommand[] | null> {
    if (!this.handle) return null
    try {
      const result = await this.handle.claude.supportedCommands(refresh)
      return result.status === 'confirmed' ? result.value.filter((command) => this.commandAllowed(command)) : null
    } catch (error) {
      logger.warn('getSupportedCommands failed', { sessionId: this.input.sessionId, error })
      return null
    }
  }

  async stopTask(taskId: string): Promise<boolean> {
    if (!this.handle) return false
    try {
      const result = await this.handle.claude.stopTask(taskId)
      return result.status === 'confirmed'
    } catch (error) {
      logger.warn('stopTask failed', { sessionId: this.input.sessionId, taskId, error })
      return false
    }
  }

  async drainChildWrites(): Promise<void> {
    await this.runtime?.settled()
    await Promise.all(this.observations.map((observation) => observation.drain()))
    if (this.closing) {
      await this.closePromise
      return
    }
    for (const child of await this.childResources()) await child.projection.drain()
  }

  async interrupt(): Promise<void> {
    this.interruptEpoch++
    this.promptSuggestion.clear()
    const interrupt = this.handle?.interrupt
    if (!interrupt) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        interrupt(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Claude interruption timed out')), 3_000)
        })
      ])
      if (result.status !== 'confirmed') throw new Error(result.error.message)
    } catch (error) {
      logger.warn('Claude interruption unconfirmed; closing the native owner', {
        sessionId: this.input.sessionId,
        error
      })
      await this.close()
    } finally {
      clearTimeout(timer)
    }
  }

  close(): Promise<void> {
    return (this.closePromise ??= this.closeQuery().catch((error) => {
      this.closePromise = undefined
      throw error
    }))
  }

  async closeForEdit(): Promise<void> {
    await this.close()
  }

  private async closeQuery(): Promise<void> {
    this.promptSuggestion.clear()
    this.closing = true
    this.pendingAdmissionContextId = undefined
    this.slashCommand?.receipt.reject(new Error('Claude closed before confirming the command'))
    if (this.parkedQuery) {
      await this.parkedQuery.warmQuery[Symbol.asyncDispose]()
      await this.parkedQuery.processDiagnostics.exited
      this.parkedQuery = undefined
    }
    const closed = await this.runtime?.shutdown()
    if (closed && closed.status !== 'confirmed') {
      this.closePromise = undefined
      throw new Error(closed.error.message)
    }
    await this.childResources()
    await Promise.all(this.observationEnds)
    await Promise.all(this.observations.map((observation) => observation.drain()))
    for (const [key, child] of this.children) {
      const resource = child.state === 'opening' ? await child.pending : child.resource
      if (!resource) continue
      this.children.set(key, { state: 'closing', resource })
      await resource.projection.stop()
      await resource.handle.release()
      this.children.delete(key)
    }
    await Promise.all(this.observations.map((observation) => observation.stop()))
    try {
      await this.teardownSession()
    } finally {
      this.hasPendingBackgroundResults = false
      this.eventQueue.close()
    }
  }

  private async observeRoot(handle: ClaudeThreadHandle): Promise<void> {
    const metadata = new ClaudeMessageMetadata(this.mcpToolMetadata, this.localAgentProtocol, this.refusalAttribution)
    const contextId = this.context!.id
    this.rootContexts.set(handle.thread.id, this.context!)
    let legacy: ClaudeObservation['legacy']
    let end!: () => void
    this.observationEnds.push(
      new Promise<void>((resolve) => {
        end = resolve
      })
    )
    const observation = await handle.claude.observe(
      async (batch) => {
        this.promptSuggestion.accept(batch)
        this.acceptNative?.(batch)
        legacy = batch.legacy ?? legacy
        this.publishInvocations(batch, 'current-turn')
        try {
          const refresh = metadata.accept(batch)
          const terminal: AgentRuntimeEvent[] = []
          const command = this.slashCommand
          const nativeResult =
            command &&
            batch.native
              .map(({ message }) => message)
              .find(
                (message) =>
                  message.type === 'result' &&
                  (message.user_message_uuid === command.requestId ||
                    ('user_message_uuids' in message &&
                      Array.isArray(message.user_message_uuids) &&
                      message.user_message_uuids.includes(command.requestId)))
              )
          if (command) this.observeSlashCommand(command, batch)
          const opensTurn = (control: ClaudeControl) =>
            control.type === 'input-boundary' ||
            (control.type === 'autonomous-turn-state' && control.state === 'started')
          for (const control of batch.controls ?? [])
            if (opensTurn(control)) await this.handleControl(control, contextId)
          for (const { source, message } of batch.native) {
            if (source !== 'live') continue
            const originalModel = readRefusalOriginalModel(message)
            if (originalModel) this.lastRefusalOriginalModel = originalModel
          }
          const replaces = batch.replaces ?? {}
          for (const [previous, replacement] of Object.entries(replaces))
            if (this.currentSources.delete(previous)) this.currentSources.add(replacement)
          const publishSources = (
            sources: readonly RuntimeMessage[],
            removed: readonly string[],
            refreshSources: boolean
          ) => {
            if (contextId === this.context?.id && !this.contextId) return
            const live = batch.live ?? []
            for (const id of live) this.currentSources.add(id)
            const projected = sources.map((source) =>
              projectRuntimeMessage(source, source.parts as CherryUIMessage['parts'], metadata.decorate)
            )
            this.eventQueue.push({
              type: 'message-projection',
              projection: {
                contextId,
                messages: projected,
                live,
                replaces,
                removed,
                legacy,
                ...(refreshSources && { refresh: sources.map((source) => source.id) }),
                inputs: Object.fromEntries(
                  sources.flatMap((source) =>
                    source.role === 'user' && source.metadata?.inputId ? [[source.id, source.metadata.inputId]] : []
                  )
                )
              }
            })
          }
          const recovery = refresh ? batch.recovery : undefined
          if (recovery) restorePlacedImageInputs(this.placedImageInputs, this.pendingImageInputs, recovery.inputs)
          if (recovery) publishSources(recovery.messages, batch.retracted, true)
          let removed = !!recovery
          for (const event of batch.events) {
            if (
              event.type === 'input.changed' &&
              event.input.inputId &&
              this.pendingImageInputs.some((pending) => pending.inputId === event.input.inputId)
            )
              trackPlacedImageInput(this.placedImageInputs, event.input.inputId, event.input)
            if (
              event.type === 'input.changed' &&
              event.input.inputId !== command?.requestId &&
              hasProductInputId(event.input)
            )
              this.eventQueue.push({ type: 'input-state', contextId, input: event.input })
            if (event.type === 'context.changed') this.eventQueue.push({ type: 'context-usage', result: event.result })
            if (this.contextId && event.type === 'subagent.upsert') this.discoverChild(event.subagent)
            if (event.type === 'snapshot') {
              if (event.contextUsage) this.eventQueue.push({ type: 'context-usage', result: event.contextUsage })
              if (this.contextId) for (const child of event.subagents ?? []) this.discoverChild(child)
            }
            if (event.type === 'closed' && event.reason !== 'shutdown' && !this.closing)
              terminal.push(this.unexpectedClose(batch, event.reason, metadata))
            if (recovery) continue
            if (isLivePartInput(event)) {
              if (batch.live?.includes(event.ref.id)) this.currentSources.add(event.ref.id)
              this.eventQueue.push({ ...metadata.decorateLive(event), contextId })
            } else if (
              event.type === 'snapshot' ||
              event.type === 'message.reconcile' ||
              event.type === 'message.remove'
            ) {
              if (event.type === 'snapshot') publishSources(event.messages, batch.retracted, true)
              else if (event.type === 'message.reconcile') publishSources([event.message], batch.retracted, true)
              else publishSources([], [event.ref.id, ...batch.retracted], false)
              removed = true
            }
          }
          if (batch.retracted.length && !removed) publishSources([], batch.retracted, false)
          for (const control of batch.controls ?? []) {
            if (opensTurn(control)) continue
            if (control.type === 'result' && nativeResult && !command?.opened) continue
            const result = await this.handleControl(control, contextId)
            if (
              result?.type === 'turn-complete' &&
              control.type === 'result' &&
              control.terminal &&
              !control.failure &&
              this.currentSources.size === 0
            ) {
              const rawResult = batch.native
                .map(({ message }) => message)
                .find((message): message is Extract<typeof message, { type: 'result' }> => message.type === 'result')
              if (rawResult && !('local_command' in rawResult && rawResult.local_command)) {
                logger.warn('Claude Code completed turn with zero projected output', {
                  sessionId: this.input.sessionId,
                  resultUuid: rawResult.uuid,
                  userMessageUuid: 'user_message_uuid' in rawResult ? rawResult.user_message_uuid : undefined,
                  userMessageUuids: 'user_message_uuids' in rawResult ? rawResult.user_message_uuids : undefined,
                  origin: rawResult.origin,
                  numTurns: rawResult.num_turns,
                  durationMs: rawResult.duration_ms,
                  durationApiMs: rawResult.duration_api_ms,
                  stopReason: rawResult.stop_reason,
                  terminalReason: rawResult.terminal_reason
                })
              }
            }
            if (result) terminal.push(result)
          }
          for (const event of terminal) this.eventQueue.push(event)
          if (command && nativeResult?.type === 'result') {
            if (command.opened) this.eventQueue.push({ type: 'autonomous-turn-state', state: 'finished' })
            if (nativeResult.subtype !== 'success' || nativeResult.is_error) {
              command.receipt.reject(new Error('Claude could not execute the command'))
            } else {
              const output = !command.opened && (command.output?.trim() || nativeResult.result?.trim())
              command.receipt.resolve(output ? { severity: 'info', title: output } : undefined)
            }
          }
          if (batch.events.some((event) => event.type === 'closed'))
            command?.receipt.reject(new Error('Claude closed before confirming the command'))
          if (batch.events.some((event) => event.type === 'closed' && event.reason !== 'shutdown') && !this.closing)
            this.eventQueue.close()
        } catch (error) {
          this.slashCommand?.receipt.reject(error)
          logAiFailure(logger, 'Claude projection failed', error, 'agent.claude.adapt', {
            source: 'application',
            kind: 'defect',
            reason: 'stream_adapter_failed',
            outcome: 'failed',
            runtime: 'claude-code'
          })
          this.eventQueue.push({ type: 'error', error })
        } finally {
          if (batch.events.some((event) => event.type === 'closed')) end()
        }
      },
      (batch) => metadata.needsRecovery(batch)
    )
    if (observation.status !== 'confirmed') {
      end()
      throw new Error(observation.error.message)
    }
    this.observations.push(observation.value)
    this.restoreChildren(this.context!)
  }

  private observeSlashCommand(command: NonNullable<typeof this.slashCommand>, batch: ClaudeObservation) {
    for (const { source, message } of batch.native) {
      if (source === 'live' && message.type === 'system' && message.subtype === 'local_command_output')
        command.output = message.content
    }
    if (command.opened) return
    for (const event of batch.events) {
      if (event.type !== 'input.changed' || event.input.inputId !== command.requestId) continue
      if (event.input.outcome === 'aborted' || event.input.outcome === 'failed') {
        command.receipt.reject(new Error(event.input.error?.message ?? 'Claude command was interrupted'))
        return
      }
      if (event.input.facts.includes('placed') && !event.input.facts.includes('locally-handled')) {
        command.opened = true
        this.eventQueue.push({
          type: 'autonomous-turn-state',
          state: 'started',
          origin: { kind: 'native-turn' },
          interactive: true
        })
        return
      }
    }
  }

  private unexpectedClose(
    batch: ClaudeObservation,
    reason: string,
    metadata: ClaudeMessageMetadata
  ): AgentRuntimeEvent {
    const error = this.nativeError ?? new Error(`Claude observation ended: ${reason}`)
    const surfaced =
      isClaudeCodeProcessFailure(error, this.processDiagnostics) && this.processDiagnostics
        ? createClaudeCodeProcessExitError(error, this.processDiagnostics)
        : error
    const snapshot = batch.recovery ?? batch.events.find((event) => event.type === 'snapshot')
    let bufferedChars = 0
    for (const source of snapshot?.messages ?? []) {
      if (source.role !== 'assistant' || !this.currentSources.has(source.id)) continue
      const visible = projectRuntimeMessage(source, source.parts as CherryUIMessage['parts'], metadata.decorate)
      for (const part of visible.parts) if (part.type === 'text') bufferedChars += part.text.length
    }
    const salvaged =
      !this.hasPendingBackgroundResults &&
      canSalvageClaudeOutput(surfaced, bufferedChars, batch.state?.aborted === true)
    logAiFailure(
      logger,
      'Claude Code query failed',
      surfaced,
      'agent.claude.prompt',
      classifyClaudeFailure(error, {
        recovered: salvaged,
        cancelled: batch.state?.aborted,
        process: this.processDiagnostics
      })
    )
    if (salvaged) settleCompletedImageInputs(this.pendingImageInputs, this.placedImageInputs)
    return salvaged ? { type: 'turn-complete' } : { type: 'error', error: surfaced }
  }

  private async handleControl(control: ClaudeControl, contextId: string): Promise<AgentRuntimeEvent | undefined> {
    const event = toAgentRuntimeEvent(control)
    if (event) {
      this.eventQueue.push(
        event.type === 'supported-commands'
          ? { ...event, commands: event.commands.filter((command) => this.commandAllowed(command)) }
          : event
      )
    }
    if (control.type === 'background-results') {
      if (contextId === this.context?.id)
        this.hasPendingBackgroundResults = control.result.status !== 'confirmed' || control.result.value.length > 0
    } else if (control.type === 'input-boundary') {
      for (const inputId of control.inputIds)
        if (this.pendingImageInputs.some((pending) => pending.inputId === inputId)) this.placedImageInputs.add(inputId)
      this.lastRefusalOriginalModel = undefined
      this.eventQueue.push({ type: this.isRunActive ? 'steer-boundary' : 'run-started', inputIds: control.inputIds })
      this.runActive = true
      this.currentSources.clear()
    } else if (control.type === 'autonomous-turn-state' && control.state === 'started') {
      this.lastRefusalOriginalModel = undefined
      this.runActive = true
      this.currentSources.clear()
    } else if (control.type === 'session') {
      if (contextId !== this.context?.id) return
      if ('permissionMode' in control) {
        const error = this.confirmPermissionMode?.(control.permissionMode)
        if (error) return { type: 'error', error }
      }
      if (control.sessionId !== this.handle!.claude.sessionId) {
        const opened = await this.runtime!.open({
          backendId: this.handle!.thread.backendId,
          id: runtimeId(control.sessionId)
        })
        if (opened.status !== 'confirmed') throw new Error(opened.error.message)
        let context: NonNullable<typeof this.context>
        try {
          if (this.slashCommand) {
            const boundary = agentSessionMessageService.persistContextBoundary(
              this.input.sessionId,
              this.slashCommand.branchHead,
              (tx, anchor) => this.prepareContext(this.spawnOptions?.env, control.sessionId, anchor, false, tx)
            )
            context = boundary.context
            this.eventQueue.push({ type: 'context-boundary', anchor: boundary.anchor })
          } else context = this.prepareContext(this.spawnOptions?.env, control.sessionId)
        } catch (error) {
          await opened.value.release()
          if (this.slashCommand)
            void this.close().catch((cause) => logger.warn('Could not retire Claude after a context switch', { cause }))
          throw error
        }
        this.context = context
        this.handle = opened.value
        await this.observeRoot(this.handle)
      }
      if (this.context.nativeThreadId !== control.sessionId)
        this.context = this.bindNativeContext(this.context, control.sessionId)
      if (this.pendingAdmissionContextId === this.context.id && this.context.nativeThreadId) {
        this.context = contexts.confirmNativeAdmission(this.context.id)?.activated ?? this.context
        if (this.context.status === 'active') this.pendingAdmissionContextId = undefined
      }
      this.updateResumeToken(control.sessionId)
    } else if (control.type === 'diagnostic') {
      logger.warn(control.message, { sessionId: this.input.sessionId, detail: control.detail })
    } else if (control.type === 'result') {
      if (control.sessionId !== this.handle?.claude.sessionId && !control.failure?.startupReason) return
      // Only task runs request structured output. Running out of retries still finishes the turn, and the
      // run keeps its final reply as the report instead of failing.
      const failure = control.failure?.subtype === 'error_max_structured_output_retries' ? undefined : control.failure
      if (control.failure && !failure) logger.warn('Claude Code ended a turn without structured output')
      if (control.terminal || failure) this.runActive = false
      if (failure) {
        this.pendingAdmissionContextId = undefined
        const refusalOriginalModel = this.lastRefusalOriginalModel
        this.lastRefusalOriginalModel = undefined
        const normalizedFailure =
          failure.stopReason || !control.stopReason ? failure : { ...failure, stopReason: control.stopReason }
        // Attribute the failure to the submitted inputs (#20030): an upstream
        // image cap on an already-sent request surfaces as the typed
        // sent-aware error instead of the generic result error.
        const error = toClaudeResultError(normalizedFailure, this.pendingImageInputs, this.placedImageInputs, {
          refusalAttribution: this.refusalAttribution,
          refusalOriginalModel
        })
        logAiFailure(logger, 'Claude Code result failed', error, 'agent.claude.prompt', classifyClaudeFailure(error))
        return { type: 'error', error }
      }
      this.lastRefusalOriginalModel = undefined
      if (!control.terminal) return
      settleCompletedImageInputs(this.pendingImageInputs, this.placedImageInputs)
      this.updateResumeToken(control.sessionId)
      const checkpoint = ClaudeForkCheckpointSchema.safeParse({
        runtime: 'claude-code',
        runtimeSessionId: control.sessionId,
        messageUuid: control.messageUuid,
        configDir: resolveClaudeConfigDirectory(this.spawnOptions?.env)
      })
      return this.completedTurn(control, {
        type: 'turn-complete',
        forkAnchor: checkpoint.success ? { checkpoint: checkpoint.data } : undefined
      })
    }
    return undefined
  }

  private rememberSubagentRelation(relation: Subagent | undefined): void {
    if (relation?.origin?.toolCallId) {
      this.subagentParentToolCallIds.set(relation.id, relation.origin.toolCallId)
    }
  }

  private discoverChild(relation: Subagent): void {
    this.rememberSubagentRelation(relation)
    if (relation.child) void this.observeChild(relation.child)
  }

  private restoreChildren(parent: ReturnType<typeof contexts.context>): void {
    for (const context of contexts.children(parent.id)) {
      if (context.status !== 'active' || !context.nativeThreadId || !context.spawnToolCallId) continue
      this.subagentParentToolCallIds.set(context.nativeThreadId, context.spawnToolCallId)
      void this.observeChild(
        { backendId: runtimeId(contextRuntimeBackendKey(context)), id: runtimeId(context.nativeThreadId) },
        undefined,
        context
      )
    }
  }

  private async childResources(): Promise<ClaudeChildResource[]> {
    const resources: ClaudeChildResource[] = []
    for (const child of this.children.values()) {
      const resource = child.state === 'opening' ? await child.pending : child.resource
      if (resource) resources.push(resource)
    }
    return resources
  }

  private async observeChild(
    thread: Thread,
    granted?: ClaudeThreadHandle,
    saved?: ReturnType<typeof contexts.context>
  ): Promise<ClaudeChildResource | undefined> {
    const key = JSON.stringify([thread.backendId, thread.id])
    const existing = this.children.get(key)
    if (existing) {
      await granted?.release()
      if (existing.state === 'closing') {
        await existing.resource.projection.stop()
        await existing.resource.handle.release()
        this.children.delete(key)
        return this.observeChild(thread, undefined, saved)
      }
      return existing.state === 'opening' ? existing.pending : existing.resource
    }
    if (this.closing) {
      await granted?.release()
      return undefined
    }
    let handle: ClaudeThreadHandle | undefined
    let resource: ClaudeChildResource | undefined
    let end = () => {}
    const pending = Promise.resolve()
      .then(async () => {
        if (granted) handle = granted
        else {
          const opened = await this.runtime!.open(thread)
          if (opened.status !== 'confirmed') throw new Error(opened.error.message)
          handle = opened.value
        }
        const relation = handle.claude.relation()
        this.rememberSubagentRelation(relation)
        let context = saved
        if (!context) {
          if (!relation) throw new Error('Native child parent is unavailable')
          const parent =
            this.rootContexts.get(relation.parent.id) ?? (await this.observeChild(relation.parent))?.projection.context
          if (!parent) throw new Error('Native child owner context is unavailable')
          context = contexts.children(parent.id).find((child) => child.nativeThreadId === thread.id)
          if (!context) {
            if (!relation.origin) throw new Error('Native child creation origin is unavailable')
            context = contexts.child(
              parent.id,
              thread.id,
              relation.origin.toolCallId,
              relation.origin.description ?? thread.id
            )
          }
        }
        const childContext = context
        const access = handle
        const metadata = new ClaudeMessageMetadata(
          this.mcpToolMetadata,
          this.localAgentProtocol,
          this.refusalAttribution
        )
        const responseOwners = new Set<string>()
        this.observationEnds.push(
          new Promise<void>((resolve) => {
            end = resolve
          })
        )
        const projection = new ChildThreadProjection(
          childContext,
          {
            ...access,
            observe: async (sink) => {
              const result = await access.claude.observe(async (batch) => {
                this.publishInvocations(batch, 'stateless')
                try {
                  const refresh = metadata.accept(batch)
                  for (const event of batch.events) {
                    await sink(event)
                    if (event.type === 'subagent.upsert') this.discoverChild(event.subagent)
                    if (event.type === 'snapshot') for (const child of event.subagents ?? []) this.discoverChild(child)
                  }
                  if (refresh) await projection.refreshDecoration()
                  for (const control of batch.controls ?? []) {
                    if (control.type !== 'response-start' || !control.messageUuid) continue
                    await projection.flush()
                    const productId = contexts.context(childContext.id).projectionState?.child?.sources
                    const ownerId = productId?.[control.messageUuid]
                    if (ownerId && !responseOwners.has(control.responseId)) {
                      responseOwners.add(control.responseId)
                      this.eventQueue.push({
                        type: 'response-start',
                        responseId: control.responseId,
                        messageId: ownerId
                      })
                    }
                  }
                } catch (error) {
                  end()
                  throw error
                } finally {
                  if (batch.events.some((event) => event.type === 'closed')) end()
                }
              })
              if (result.status !== 'confirmed') end()
              return result
            }
          },
          async () => {
            const archive = await access.claude.archive({ refresh: false })
            if (archive.status !== 'confirmed') throw new Error(archive.error.message)
            const aliases = Object.fromEntries(archive.value.content.map((message) => [message.id, message.id]))
            return {
              messages: archive.value.content,
              legacy: archive.value.legacy,
              removed: archive.value.retracted,
              aliases: Object.assign(aliases, archive.value.aliases)
            }
          },
          metadata.decorate,
          undefined,
          (event) => metadata.decorateLive(event)
        )
        resource = { relation, handle: access, projection }
        await projection.attach()
        this.children.set(key, { state: 'attached', resource })
        this.restoreChildren(childContext)
        return resource
      })
      .catch(async (error) => {
        end()
        logger.error('Claude child observation failed', { thread, error })
        if (resource) {
          try {
            await resource.projection.stop()
          } catch (flushError) {
            this.children.set(key, { state: 'closing', resource })
            logger.error('Failed to flush Claude child attachment', { thread, error: flushError })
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

  private bindApprovalEmitter(): void {
    if (!this.approvalEmitter) return
    this.approvalEmitter.resolveParentToolCallId = (agentId) => this.subagentParentToolCallIds.get(agentId)
    this.approvalEmitter.emit = (request) => this.eventQueue.push({ type: 'tool-approval-request', request })
    this.approvalEmitter.emitInput = (request) =>
      this.eventQueue.push({
        type: 'tool-input-available',
        ...request,
        providerExecuted: true,
        dynamic: true
      })
  }

  /**
   * Tear down all session-scoped resources. This is the ONLY place they are disposed — wired only to
   * close()/the query-loop error path, never to a turn boundary. Centralising disposal here is what
   * keeps the lifetime correct: there is no per-resource dispose for a turn handler to misplace.
   * Runs ONCE per connection: the second of the close/query-loop-error pair must no-op, because a
   * successor connection for the same session (e.g. after a model edit reconnect) may have registered
   * fresh session-keyed state by then — approval registry entries, tool-policy snapshot — and a
   * repeated by-id dispose would destroy the successor's state, not ours.
   */
  private async teardownSession(): Promise<void> {
    if (this.sessionTornDown) return
    this.sessionTornDown = true
    this.subagentParentToolCallIds.clear()
    this.approvalEmitter?.dispose?.()
    await this.disposeSettings()
  }

  protected abstract disposeSettings(): void | Promise<void>
  /** Runs before a turn or a steer is submitted; a throw keeps the input from the CLI. */
  protected async checkInput(): Promise<void> {}

  protected confirmPermissionMode?(effective: string | undefined): Error | undefined
  protected acceptNative?(batch: ClaudeObservation): void
  protected commandAllowed(command: AgentSessionSlashCommand): boolean {
    return !isHostManagedSlashCommand(command)
  }
  protected completedTurn(
    _control: Extract<ClaudeControl, { type: 'result' }>,
    event: Extract<AgentRuntimeEvent, { type: 'turn-complete' }>
  ): AgentRuntimeEvent {
    return event
  }

  private updateResumeToken(resumeToken: string): void {
    if (resumeToken === this.resumeToken) return
    this.resumeToken = resumeToken
    this.eventQueue.push({ type: 'resume-token', token: resumeToken })
  }

  private publishInvocations(batch: ClaudeObservation, messageAssociation: 'current-turn' | 'stateless'): void {
    if (this._usageCapture?.owner !== 'agent-sdk') return
    for (const { usage, ...invocation } of batch.invocations ?? []) {
      const noCacheTokens = usage?.input_tokens ?? 0
      const cacheReadTokens = usage?.cache_read_input_tokens ?? 0
      const cacheWriteTokens = usage?.cache_creation_input_tokens ?? 0
      const inputTokens = noCacheTokens + cacheReadTokens + cacheWriteTokens
      const outputTokens = usage?.output_tokens ?? 0
      this.eventQueue.push({
        type: 'usage',
        invocation: {
          ...invocation,
          requestId: `claude-agent:${invocation.responseId}`,
          model: invocation.model ?? this.sdkModelId ?? this.input.modelId,
          ...(usage
            ? {
                usage: {
                  inputTokens,
                  outputTokens,
                  totalTokens: inputTokens + outputTokens,
                  noCacheTokens,
                  cacheReadTokens,
                  cacheWriteTokens
                }
              }
            : {}),
          messageAssociation
        }
      })
    }
  }
}

/**
 * Whether the turn's model accepts native image input. Unresolvable models keep the
 * legacy always-native behavior instead of silently degrading images to OCR text.
 */
function resolveModelImageSupport(uniqueModelId: UniqueModelId): boolean {
  try {
    const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
    return isVisionModel(modelService.getByKey(providerId, modelId))
  } catch (error) {
    logger.warn('Failed to resolve model for image support; assuming vision-capable', {
      uniqueModelId,
      error
    })
    return true
  }
}

/**
 * Capability-driven multi-image limit for the turn's model (#20030).
 * Unresolvable models keep the legacy unlimited behavior; only a declared
 * limit enforces a pre-send rejection.
 */
function resolveModelImageLimit(uniqueModelId: UniqueModelId): number | undefined {
  try {
    const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
    return resolveMaxAgentImages(modelService.getByKey(providerId, modelId))
  } catch (error) {
    logger.warn('Failed to resolve model for image limit; assuming unlimited', {
      uniqueModelId,
      error
    })
    return undefined
  }
}

async function toSdkUserMessage(
  message: AgentSessionMessageEntity,
  resumeToken?: string,
  systemReminder = false,
  {
    supportsAttachmentReads = false,
    supportsImages = true,
    maxImages
  }: { supportsAttachmentReads?: boolean; supportsImages?: boolean; maxImages?: number } = {}
): Promise<SDKUserMessage> {
  let content = await materializeUserContent(message, supportsImages, supportsAttachmentReads, maxImages)
  if (systemReminder) {
    content = applySteerReminder(content)
  }

  return {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: resumeToken ?? ''
  }
}

/**
 * Wrap a steer reminder into user content so the model re-reads the system
 * prompt before its next action. Handles both string and array (text+image)
 * content shapes.
 */
function applySteerReminder(content: SDKUserMessage['message']['content']): SDKUserMessage['message']['content'] {
  if (Array.isArray(content)) {
    let wrappedText = false
    const wrapped = content.map((part) => {
      if (part.type !== 'text' || !part.text.trim()) return part
      wrappedText = true
      return { ...part, text: wrapSteerReminder(part.text) }
    })
    return wrappedText ? wrapped : [{ type: 'text', text: wrapSteerReminder('') }, ...wrapped]
  }
  return content.trim() ? wrapSteerReminder(content) : content
}

/**
 * Build SDK user content from a message entity. Non-image attachments are sent as
 * current local paths so the Agent decides how to inspect them with its tools. Images
 * keep the capability-aware path: supported formats become native Anthropic image
 * blocks (and also include their local paths when available), while first-party images
 * use shared OCR/native-fallback routing when vision is unavailable, and
 * unlisted-extension images survive routing as file parts for the path fallback.
 * Assistant attachment handles remain an additional compatibility interface; external
 * files and images that cannot be materialized fall back to paths.
 *
 * **Side effect**: performs file I/O via {@link materializeNativeFilePart}.
 */
async function materializeUserContent(
  message: AgentSessionMessageEntity,
  supportsImages: boolean,
  supportsAttachmentReads: boolean,
  maxImages?: number
): Promise<SDKUserMessage['message']['content']> {
  const parts = message.data?.parts ?? []
  const firstPartyFileParts = parts.filter(
    (part): part is FileUIPart => part.type === 'file' && Boolean(readCherryMeta(part)?.fileEntryId)
  )
  const firstPartyImageParts = firstPartyFileParts.filter(isImageFilePart)
  const firstPartyPathParts = firstPartyFileParts.filter((part) => !isImageFilePart(part))
  const routedParts = parts.filter(
    (part) =>
      part.type === 'text' ||
      isScheduledRunReportPart(part) ||
      (part.type === 'file' && Boolean(readCherryMeta(part)?.fileEntryId) && isImageFilePart(part))
  )
  const externalFileParts = parts.filter(
    (part): part is FileUIPart => part.type === 'file' && !readCherryMeta(part)?.fileEntryId
  )
  const originalFirstPartyFiles = new Map(
    firstPartyFileParts
      .map((part) => [readCherryMeta(part)?.fileEntryId, part] as const)
      .filter((entry): entry is [string, FileUIPart] => Boolean(entry[0]))
  )

  let preparedParts = routedParts
  let turnAttachments: ReturnType<typeof collectAssistantFileAttachments> = []
  if (supportsAttachmentReads && firstPartyFileParts.length > 0) {
    turnAttachments = collectAssistantFileAttachments([{ id: message.id, role: 'user', parts }])
  }
  if (firstPartyImageParts.length > 0) {
    const userMessage = { id: message.id, role: 'user', parts: routedParts } as CherryUIMessage
    const attachments = supportsAttachmentReads ? turnAttachments : collectFileAttachments([userMessage])
    const [prepared] = await prepareChatMessages([userMessage], {
      attachments,
      nativeSupport: { image: supportsImages, pdf: false, audio: false, video: false },
      isToolCapable: supportsAttachmentReads,
      // An unlisted-extension image (AVIF/HEIC — accepted wildcard on the agent surface) must
      // stay a file part so the local-path fallback below still holds its file reference.
      keepUnroutableFileParts: true
    })
    preparedParts = prepared.parts
  }

  const text = extractAgentMessageText(preparedParts)
  // Capability-driven multi-image guard (#20030): static pre-check on the
  // parts that would become native image blocks — before file I/O and before
  // the paid SDK call. Supported models keep every image in the user's order;
  // over-limit turns throw with the actual limit and the draft stays intact.
  if (maxImages !== undefined && supportsImages) {
    const nativeCandidates = [
      ...preparedParts.filter((part): part is FileUIPart => part.type === 'file'),
      ...firstPartyPathParts,
      ...externalFileParts
    ].filter((part) => {
      const fileEntryId = readCherryMeta(part)?.fileEntryId
      const originalPart = (fileEntryId && originalFirstPartyFiles.get(fileEntryId)) || part
      return isImageFilePart(originalPart) && canBeClaudeImage(part)
    })
    if (nativeCandidates.length > maxImages) {
      throw new AgentImageLimitError({ limit: maxImages, count: nativeCandidates.length, runtime: 'claude-code' })
    }
  }
  const images: ImageBlockParam[] = []
  const pathCandidates: Array<{ part: FileUIPart; required: boolean }> = []
  const unavailableParts: FileUIPart[] = []
  // A part that cannot become an image block still reaches the agent through its own path;
  // only one with nowhere to point is unavailable.
  const routeWithoutImage = (originalPart: FileUIPart): void => {
    if (readCherryMeta(originalPart)?.fileEntryId || originalPart.url?.startsWith('file://')) {
      pathCandidates.push({ part: originalPart, required: true })
    } else {
      unavailableParts.push(originalPart)
    }
  }

  for (const part of [
    ...preparedParts.filter((part): part is FileUIPart => part.type === 'file'),
    ...firstPartyPathParts,
    ...externalFileParts
  ]) {
    const fileEntryId = readCherryMeta(part)?.fileEntryId
    const originalPart = (fileEntryId && originalFirstPartyFiles.get(fileEntryId)) || part
    if (!isImageFilePart(originalPart) || !supportsImages || !canBeClaudeImage(part)) {
      routeWithoutImage(originalPart)
      continue
    }

    const preparedDataUrl = part.url ? parseDataUrl(part.url) : null
    if (preparedDataUrl?.isBase64 && preparedDataUrl.data.length === 0) {
      routeWithoutImage(originalPart)
      continue
    }
    let parsed = fileEntryId && preparedDataUrl?.isBase64 ? preparedDataUrl : null
    if (!parsed) {
      const inlineType = toClaudeImageMediaType(preparedDataUrl?.mediaType)
      const materialized = await materializeNativeFilePart(inlineType ? { ...part, mediaType: inlineType } : part)
      if (!materialized) {
        // Conversion found nothing sendable — the file itself may still be readable at its path.
        routeWithoutImage(originalPart)
        continue
      }
      parsed = materialized.url ? parseDataUrl(materialized.url) : null
    }

    if (!parsed?.isBase64 || parsed.data.length === 0) {
      routeWithoutImage(originalPart)
      continue
    }

    const claudeType = toClaudeImageMediaType(parsed.mediaType)
    if (claudeType) {
      images.push({
        type: 'image',
        source: { type: 'base64', media_type: claudeType, data: parsed.data }
      })
      if (readCherryMeta(originalPart)?.fileEntryId || originalPart.url?.startsWith('file://')) {
        pathCandidates.push({ part: originalPart, required: false })
      }
      continue
    }

    // Converted, but into a type the image blocks cannot carry (BMP, TIFF …).
    routeWithoutImage(originalPart)
  }

  const resolvedPaths = await extractAttachmentPaths(pathCandidates)
  unavailableParts.push(...resolvedPaths.unavailable)
  let textContent = appendAgentAttachmentPaths(text, resolvedPaths.files)
  if (supportsAttachmentReads) textContent = appendAttachmentManifest(textContent, turnAttachments)
  if (unavailableParts.length > 0) {
    const names = unavailableParts.map((part) => part.filename || 'attachment')
    logger.warn('Claude Code attachments could not be sent', { attachments: names })
    const renderedNames = message.delivery ? names.map((name) => JSON.stringify(name)) : names
    const note = `Unavailable attachments: ${renderedNames.join(', ')}`
    textContent = textContent.trim() ? `${textContent}\n\n${note}` : note
  }
  textContent = wrapAgentSessionDeliveryContent(message, textContent)
  if (images.length === 0) return textContent
  return textContent.trim() ? [{ type: 'text', text: textContent }, ...images] : images
}

function appendAttachmentManifest(
  text: string,
  attachments: ReadonlyArray<{ displayName: string; handle: string }>
): string {
  if (attachments.length === 0) return text

  const list = attachments
    .map(({ displayName, handle }) => `- ${JSON.stringify(displayName)} (handle: ${handle})`)
    .join('\n')
  const section = `Attachment manifest:\n${list}`
  return text.trim() ? `${text}\n\n${section}` : section
}

interface ResolvedAttachmentPath {
  filename?: string
  path: string
}

/** Resolve current managed paths so userData relocation never leaves a stale path in the prompt. */
async function extractAttachmentPaths(
  entries: Array<{ part: FileUIPart; required: boolean }>
): Promise<{ files: ResolvedAttachmentPath[]; unavailable: FileUIPart[] }> {
  const files: ResolvedAttachmentPath[] = []
  const unavailable: FileUIPart[] = []
  for (const { part, required } of entries) {
    const fileEntryId = readCherryMeta(part)?.fileEntryId
    try {
      let resolved: AbsoluteFilePath
      if (readCherryMeta(part)?.remoteAttachment && part.url?.startsWith('file://')) {
        resolved = AbsoluteFilePathSchema.parse(fileURLToPath(part.url))
      } else if (fileEntryId) {
        resolved = AbsoluteFilePathSchema.parse(application.get('FileManager').getPhysicalPath(fileEntryId))
      } else if (part.url?.startsWith('file://')) {
        resolved = AbsoluteFilePathSchema.parse(fileURLToPath(part.url))
      } else {
        if (required) unavailable.push(part)
        continue
      }

      // `getPhysicalPath` is a DB lookup: it resolves an entry whose bytes may already be
      // gone. Announcing a dead path would send the agent hunting; `unverifiable` (EACCES,
      // a stalled network volume) still gets announced rather than dropped on a transient.
      if ((await probeReadable(resolved)) === 'missing') {
        if (required) {
          logger.warn('Attachment path no longer exists', { fileEntryId })
          unavailable.push(part)
        }
        continue
      }
      files.push({ filename: part.filename, path: resolved })
    } catch (error) {
      if (required) {
        logger.warn('Failed to resolve an attachment path', error as Error, { fileEntryId })
        unavailable.push(part)
      }
    }
  }
  return { files, unavailable }
}

function isImageFilePart(part: FileUIPart): boolean {
  if (part.mediaType?.toLowerCase().startsWith('image/')) return true
  if (part.url?.startsWith('data:') && toClaudeImageMediaType(parseDataUrl(part.url)?.mediaType)) return true
  const filename = part.filename?.toLowerCase()
  const url = part.url && !part.url.startsWith('data:') ? part.url.toLowerCase().split(/[?#]/, 1)[0] : undefined
  return imageExts.some((extension) => filename?.endsWith(extension) || url?.endsWith(extension))
}

/**
 * Whether the part can become one of Claude's image blocks at all. A declared image type the
 * blocks cannot carry (TIFF, AVIF, HEIC …) answers here, before its bytes are converted: the
 * conversion can only fail, and the local-path fallback delivers the file either way.
 */
function canBeClaudeImage(part: FileUIPart): boolean {
  const inlineType = part.url?.startsWith('data:') ? parseDataUrl(part.url)?.mediaType : undefined
  const mediaType = (inlineType ?? part.mediaType)?.toLowerCase()
  if (!mediaType || mediaType === 'application/octet-stream') {
    // Mirror shared `canBeClaudeNativeImagePart` (#20030 inv_8caa9ed990ab4fb6):
    // a known image extension that is not natively supported (BMP, TIFF,
    // AVIF, HEIC…) takes the local-path fallback and must not count toward
    // the native cap. Unknown extensions defer to materialization and count.
    // Conflicting generic-MIME metadata resolves from the actual file URL.
    const filename = part.filename?.toLowerCase()
    const url = part.url && !part.url.startsWith('data:') ? part.url.toLowerCase().split(/[?#]/, 1)[0] : undefined
    const urlExt = url ? AGENT_IMAGE_EXTS.find((extension) => url.endsWith(extension)) : undefined
    const nameExt = AGENT_IMAGE_EXTS.find((extension) => filename?.endsWith(extension))
    const knownExt = urlExt ?? nameExt
    if (knownExt) return (CLAUDE_NATIVE_EXTS as readonly string[]).includes(knownExt)
    return true
  }
  if (mediaType.startsWith('image/')) return toClaudeImageMediaType(mediaType) !== null

  const filename = part.filename?.toLowerCase()
  const url = part.url && !part.url.startsWith('data:') ? part.url.toLowerCase().split(/[?#]/, 1)[0] : undefined
  const resolvedExt =
    AGENT_IMAGE_EXTS.find((extension) => url?.endsWith(extension)) ??
    AGENT_IMAGE_EXTS.find((extension) => filename?.endsWith(extension))
  if (!resolvedExt) return false
  return (CLAUDE_NATIVE_EXTS as readonly string[]).includes(resolvedExt)
}

const CLAUDE_NATIVE_EXTS = ['.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.gif', '.webp'] as const

// Mirror shared `toClaudeNativeMediaType` (#20030): legacy aliases such as
// `image/pjpeg` (the extension-derived MIME for `.jfif`) resolve canonically
// so admission counts and driver native routing agree on the same parts.
function toClaudeImageMediaType(value: string | undefined) {
  switch (value?.toLowerCase()) {
    case 'image/jpg':
    case 'image/jpeg':
    case 'image/pjpeg':
    case 'image/x-jpeg':
      return 'image/jpeg'
    case 'image/png':
    case 'image/x-png':
      return 'image/png'
    case 'image/gif':
    case 'image/x-gif':
      return 'image/gif'
    case 'image/webp':
    case 'image/x-webp':
      return 'image/webp'
    default:
      return null
  }
}
