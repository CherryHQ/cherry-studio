import { randomUUID } from 'node:crypto'

import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { DynamicToolUIPart, FinishReason } from 'ai'

import { application } from '@application'
import { runtimeId, type ItemRef, type RuntimePartEdit } from '@cherrystudio/agent-runtime'
import type { CanonicalToolCall, ToolApprovalPrompt } from '@cherrystudio/agent-runtime/tools'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import type { AttachedLocalSkillDescriptor } from '@main/ai/mcp/servers/localAgentSkillsServer'
import { toolApprovalRegistry, type DispatchDecision } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { resolveEffectiveLocalRuntimeCapabilities } from '@shared/ai/agentRuntimeCapabilities'
import type { AgentSessionSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import {
  ElicitationFormSchema,
  elicitationChoices,
  elicitationQuestionSlots,
  elicitationValidator,
  type ElicitationContent
} from '@shared/ai/elicitation'
import type { LocalAgentModelSelection, LocalAgentRuntime, LocalAgentSessionInfo } from '@shared/ai/localAgent'
import { buildCherryProviderMetadata } from '@shared/data/types/uiParts'
import { AsyncEventQueue } from '@shared/utils/async'

import {
  bindLocalContext,
  computeLocalAgentSignaturesForAgentId,
  localBindingMatches,
  localContext,
  type LocalAgentProfileSignatures,
  type LocalLaunchTarget
} from '../agentSession/localContext'
import { bindNativeInput } from '../agentSession/nativeSubmission'
import { contextRuntimeBackendKey } from '../agentSession/threadOwnership'
import { resolveCustomLocalAgentSkills } from './localAgentSkillMount'
import { isSessionMcpGatewayAvailable, LocalSessionCapabilityHost } from './LocalSessionCapabilityHost'
import type {
  AgentRuntimeConnection,
  AgentRuntimeEvent,
  AgentRuntimeUserInput,
  AgentRuntimeReconcileResult
} from './types'

const localConnectionLogger = loggerService.withContext('LocalConnection')

export type LocalSource = { ref: ItemRef; contextId: string; nextPart: number }

function isLocalAgentAuthenticationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ('code' in error && error.code === -32000) return true
  if (error instanceof Error && error.name === 'AuthenticationError') return true
  const message = error instanceof Error ? error.message : String(error)
  return /^(?:(?:IpcError|Error):\s*)*(?:401\b[^\r\n]*)?(?:auth(?:entication)?[\s_-]+required|no authentication method selected|not authenticated|not logged in|login[\s_-]+required)\b/i.test(
    message.trim()
  )
}

export abstract class LocalConnection implements AgentRuntimeConnection {
  readonly sessionCostScope = 'native-session' as const
  readonly events = new AsyncEventQueue<AgentRuntimeEvent>()
  private info?: LocalAgentSessionInfo
  get localRuntime(): LocalAgentRuntime {
    return this.config
  }
  get localSessionInfo(): LocalAgentSessionInfo {
    return (this.info ??= { models: [], images: false, resume: false })
  }
  protected supportedCommands: AgentSessionSlashCommand[] | null = null
  protected readonly abort = new AbortController()
  protected turnAbort = new AbortController()
  private unattendedDenial?: string
  private context?: AgentSessionContextRow
  private turnHasProductInput = false
  private nativeThreadId?: string
  private pendingForkIdentity?: { readonly threadId: string; readonly hash: string }
  private pendingForkSkills?: { readonly threadId: string; readonly hash: string }
  private activeSource?: LocalSource
  private contentPart?: { type: 'text' | 'reasoning'; part: number }
  get contextId() {
    return this.context?.id
  }
  protected active = false
  protected closed = false
  private authFailed = false
  private readonly accountGeneration: number
  protected readonly capabilityHost = new LocalSessionCapabilityHost()
  private profileSignatures?: LocalAgentProfileSignatures
  private closing?: Promise<void>
  private completeTurn?: () => void
  private turnDone: Promise<void> = Promise.resolve()
  protected readonly tools = new Map<
    string,
    {
      part: number
      source: LocalSource
      name: string
      input?: unknown
      callProviderMetadata?: SharedV3ProviderMetadata
    }
  >()

  constructor(
    protected readonly sessionId: string,
    protected readonly agentId: string,
    protected readonly config: LocalAgentRuntime,
    protected target: LocalLaunchTarget,
    protected readonly headless = false,
    profileSignatures?: LocalAgentProfileSignatures
  ) {
    if (target.kind === 'resume') this.context = target.context
    this.accountGeneration = application.getExisting?.('LocalAgentAuthService')?.getAccountGeneration(config) ?? 0
    this.profileSignatures = profileSignatures
    this.capabilityHost.configureIdentity(agentId, {
      previousHash: this.injectedIdentityHash,
      onCommitHash: (hash) => this.commitInjectedIdentityHash(hash)
    })
    this.capabilityHost.syncSkillsState(this.injectedSkillsHash)
  }

  protected configureSkillsWithPersistence(
    skills: readonly AttachedLocalSkillDescriptor[] | undefined,
    useSkillBridge: boolean
  ): void {
    this.capabilityHost.configureSkills(skills, useSkillBridge, {
      previousHash: this.injectedSkillsHash,
      onCommitHash: (hash) => this.commitInjectedSkillsHash(hash)
    })
  }

  protected setProfileSignatures(signatures: LocalAgentProfileSignatures): void {
    this.profileSignatures = signatures
  }

  protected get injectedPromptHash(): string | undefined {
    return this.context?.runtimeMeta?.injectedPromptHash
  }

  protected get injectedIdentityHash(): string | undefined {
    return this.context?.runtimeMeta?.injectedIdentityHash
  }

  protected get injectedSkillsHash(): string | undefined {
    return this.context?.runtimeMeta?.injectedSkillsHash
  }

  protected commitFallbackSystemPromptHash(nextHash: string | undefined): void {
    if (nextHash === undefined || !this.context) return
    try {
      this.context = agentSessionContextService.setInjectedPromptHash(this.context.id, nextHash) ?? this.context
      if (this.target.kind === 'resume') {
        this.target = { ...this.target, context: this.context }
      }
    } catch (error) {
      localConnectionLogger.warn('Failed to persist fallback system prompt hash', {
        sessionId: this.sessionId,
        error
      })
    }
  }

  protected setPersistedIdentityHash(nextHash: string | undefined): void {
    if (!this.context) return
    try {
      this.context = agentSessionContextService.setInjectedIdentityHash(this.context.id, nextHash ?? '') ?? this.context
      if (this.target.kind === 'resume') {
        this.target = { ...this.target, context: this.context }
      }
    } catch (error) {
      localConnectionLogger.warn('Failed to persist injected identity hash', {
        sessionId: this.sessionId,
        error
      })
    }
  }

  protected commitInjectedIdentityHash(nextHash: string | undefined): void {
    if (nextHash !== undefined) this.setPersistedIdentityHash(nextHash)
  }

  protected setPersistedSkillsHash(nextHash: string | undefined): void {
    if (!this.context) return
    try {
      this.context = agentSessionContextService.setInjectedSkillsHash(this.context.id, nextHash ?? '') ?? this.context
      if (this.target.kind === 'resume') {
        this.target = { ...this.target, context: this.context }
      }
    } catch (error) {
      localConnectionLogger.warn('Failed to persist injected skills hash', {
        sessionId: this.sessionId,
        error
      })
    }
  }

  protected commitInjectedSkillsHash(nextHash: string | undefined): void {
    if (nextHash !== undefined) this.setPersistedSkillsHash(nextHash)
  }

  protected async onGatewayToolsHotReloaded(): Promise<'current' | 'rebuild'> {
    return 'current'
  }

  abstract send(input: AgentRuntimeUserInput): Promise<void>
  protected abstract stop(): Promise<void>

  async getSupportedCommands(): Promise<AgentSessionSlashCommand[] | null> {
    return this.supportedCommands
  }

  protected publishCommands(commands: AgentSessionSlashCommand[]) {
    this.supportedCommands = commands
    this.events.push({ type: 'supported-commands', commands })
  }

  close(): Promise<void> {
    this.closed = true
    this.abort.abort()
    return (this.closing ??= this.stop().finally(() => this.dispose()))
  }
  closeForEdit(): Promise<void> {
    return this.close()
  }
  protected async waitForTurn() {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.turnDone,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1000)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  syncLocalModelTarget(selection: LocalAgentModelSelection): void {
    this.target = {
      ...this.target,
      sessionModelOverride: selection.kind !== 'native-default',
      model: selection
    }
  }

  async reconcile({
    headless = false,
    knowledgeBaseIds
  }: { headless?: boolean; knowledgeBaseIds?: readonly string[] } = {}): Promise<AgentRuntimeReconcileResult> {
    if (headless !== this.headless) return 'rebuild'
    const current = agentProviderService.getBinding(this.agentId)
    if (!current?.enabled) return this.active ? 'rebuild' : 'invalid'
    if (this.closed || this.authFailed) return 'rebuild'
    const currentGeneration = application.getExisting?.('LocalAgentAuthService')?.getAccountGeneration(this.config) ?? 0
    if (currentGeneration !== this.accountGeneration) return 'rebuild'
    if (this.profileSignatures) {
      const latest = await computeLocalAgentSignaturesForAgentId(this.agentId, {
        sessionId: this.sessionId,
        headless
      })
      if (latest.launchProfileSignature !== this.profileSignatures.launchProfileSignature) {
        return 'rebuild'
      }
      const gatewayChanged = latest.gatewayCapabilitySignature !== this.profileSignatures.gatewayCapabilitySignature
      const skillsChanged = latest.skillSignature !== this.profileSignatures.skillSignature
      if (gatewayChanged || skillsChanged) {
        // Rebuild when skills change without an active gateway skill bridge (e.g. Claude `--plugin-dir`).
        if (skillsChanged && !this.capabilityHost.hasSkillBridge) {
          return 'rebuild'
        }
        // D2: Hot-refresh via tools/list_changed when an active SSE subscriber exists; otherwise rebuild.
        if (this.capabilityHost.hasGateway && this.capabilityHost.canHotReloadTools()) {
          if (skillsChanged) {
            const latestSkills = await resolveCustomLocalAgentSkills(this.agentId, {
              sessionId: this.sessionId,
              headless
            })
            this.capabilityHost.refreshSkills(latestSkills)
          }
          await this.capabilityHost.notifyToolsChanged()
          this.profileSignatures = latest
          if ((await this.onGatewayToolsHotReloaded()) === 'rebuild') return 'rebuild'
        } else {
          return 'rebuild'
        }
      }
    }
    if (
      !localBindingMatches(
        this.target,
        current,
        this.headless ? undefined : agentSessionService.getLocalModel(this.sessionId)
      )
    ) {
      return 'rebuild'
    }
    const canMountGateway =
      resolveEffectiveLocalRuntimeCapabilities(this.config).supportsSessionMcp && isSessionMcpGatewayAvailable()
    const kbResult = await this.capabilityHost.syncSelectedKnowledgeBaseIds(this.agentId, knowledgeBaseIds, {
      canMountGateway
    })
    if (kbResult === 'rebuild') return 'rebuild'
    if (knowledgeBaseIds !== undefined && this.capabilityHost.hasGateway && this.capabilityHost.canHotReloadTools()) {
      if ((await this.onGatewayToolsHotReloaded()) === 'rebuild') return 'rebuild'
    }
    return 'current'
  }

  protected publishResumeToken(token: string, options?: { preservesHistory?: boolean }) {
    const switchedThread = Boolean(this.nativeThreadId && this.nativeThreadId !== token)
    const inheritedIdentityHash = options?.preservesHistory
      ? (this.injectedIdentityHash ?? this.capabilityHost.currentDeliveredIdentityHash)
      : undefined
    const inheritedSkillsHash = options?.preservesHistory
      ? (this.injectedSkillsHash ?? this.capabilityHost.currentDeliveredSkillsHash)
      : undefined
    this.nativeThreadId = token
    if (this.context && !this.context.nativeThreadId) this.context = bindLocalContext(this.context.id, token)
    if (switchedThread && (!this.context || this.context.nativeThreadId !== token)) {
      if (options?.preservesHistory) {
        this.pendingForkIdentity = inheritedIdentityHash ? { threadId: token, hash: inheritedIdentityHash } : undefined
        this.pendingForkSkills = inheritedSkillsHash ? { threadId: token, hash: inheritedSkillsHash } : undefined
        this.capabilityHost.syncIdentityState(inheritedIdentityHash)
        this.capabilityHost.syncSkillsState(inheritedSkillsHash)
      } else {
        this.pendingForkIdentity = undefined
        this.pendingForkSkills = undefined
        this.capabilityHost.syncIdentityState(undefined)
        this.capabilityHost.syncSkillsState(undefined)
        this.capabilityHost.fallbackPrompt.clear()
      }
    }
    this.events.push({ type: 'resume-token', token })
  }

  protected switchLocalContext(parentId: string, nativeId: string, options?: { preservesHistory?: boolean }): string {
    const inheritedIdentityHash = options?.preservesHistory
      ? (this.injectedIdentityHash ?? this.capabilityHost.currentDeliveredIdentityHash)
      : undefined
    const inheritedSkillsHash = options?.preservesHistory
      ? (this.injectedSkillsHash ?? this.capabilityHost.currentDeliveredSkillsHash)
      : undefined
    const { anchor, context } = agentSessionMessageService.persistContextBoundary(
      this.sessionId,
      parentId,
      (tx, anchor) => {
        const context = localContext(
          this.sessionId,
          this.agentId,
          anchor,
          this.target,
          nativeId,
          undefined,
          tx,
          this.headless
        )
        if (!context) throw new Error('Local agent binding changed during the context switch')
        return context
      }
    )
    this.context = context
    this.target = { ...this.target, kind: 'resume', context }
    this.pendingForkIdentity = undefined
    this.pendingForkSkills = undefined
    if (options?.preservesHistory) {
      if (inheritedIdentityHash) this.commitInjectedIdentityHash(inheritedIdentityHash)
      if (inheritedSkillsHash) this.commitInjectedSkillsHash(inheritedSkillsHash)
      this.capabilityHost.syncIdentityState(inheritedIdentityHash)
      this.capabilityHost.syncSkillsState(inheritedSkillsHash)
    } else {
      this.capabilityHost.syncIdentityState(context.runtimeMeta?.injectedIdentityHash)
      this.capabilityHost.syncSkillsState(context.runtimeMeta?.injectedSkillsHash)
      this.capabilityHost.fallbackPrompt.clear()
    }
    this.events.push({ type: 'context-boundary', anchor })
    this.publishResumeToken(nativeId, options)
    return anchor
  }
  protected attachLocalContext(nativeId: string): boolean {
    if (this.context?.nativeThreadId === nativeId) return true
    const context = agentSessionContextService.localRootForThread(this.sessionId, this.config.providerId, nativeId)
    if (!context) return false
    if (this.pendingForkIdentity?.threadId !== nativeId) this.pendingForkIdentity = undefined
    if (this.pendingForkSkills?.threadId !== nativeId) this.pendingForkSkills = undefined
    this.context = context
    this.nativeThreadId = nativeId
    this.target = { ...this.target, kind: 'resume', context }
    this.capabilityHost.syncIdentityState(context.runtimeMeta?.injectedIdentityHash)
    this.capabilityHost.syncSkillsState(context.runtimeMeta?.injectedSkillsHash)
    return true
  }

  claimLocalContext(inputId: string, resume = this.nativeThreadId): boolean {
    if (this.context && (!resume || this.context.nativeThreadId === resume)) {
      return localBindingMatches(
        this.target,
        agentProviderService.getBinding(this.agentId),
        this.headless ? undefined : agentSessionService.getLocalModel(this.sessionId)
      )
    }
    const context = localContext(
      this.sessionId,
      this.agentId,
      inputId,
      this.target,
      resume,
      undefined,
      undefined,
      this.headless
    )
    if (!context) return false
    const previousContextId = this.context?.id
    this.context = resume && !context.nativeThreadId ? bindLocalContext(context.id, resume) : context
    this.target = { ...this.target, kind: 'resume', context: this.context }
    const pendingFork = resume && this.pendingForkIdentity?.threadId === resume ? this.pendingForkIdentity : undefined
    if (pendingFork) this.pendingForkIdentity = undefined
    if (pendingFork && !this.context.runtimeMeta?.injectedIdentityHash) {
      this.commitInjectedIdentityHash(pendingFork.hash)
    }
    if (previousContextId && previousContextId !== this.context.id) {
      this.capabilityHost.syncIdentityState(this.context.runtimeMeta?.injectedIdentityHash ?? pendingFork?.hash)
    } else if (pendingFork) {
      this.capabilityHost.syncIdentityState(this.context.runtimeMeta?.injectedIdentityHash ?? pendingFork.hash)
    }
    const pendingForkSkills = resume && this.pendingForkSkills?.threadId === resume ? this.pendingForkSkills : undefined
    if (pendingForkSkills) this.pendingForkSkills = undefined
    if (pendingForkSkills && !this.context.runtimeMeta?.injectedSkillsHash) {
      this.commitInjectedSkillsHash(pendingForkSkills.hash)
    }
    if (previousContextId && previousContextId !== this.context.id) {
      this.capabilityHost.syncSkillsState(this.context.runtimeMeta?.injectedSkillsHash ?? pendingForkSkills?.hash)
    } else if (pendingForkSkills) {
      this.capabilityHost.syncSkillsState(this.context.runtimeMeta?.injectedSkillsHash ?? pendingForkSkills.hash)
    }
    return true
  }

  private confirmPendingAdmission(admittedProductInput = this.turnHasProductInput) {
    if (!admittedProductInput || !this.context || !this.context.nativeThreadId || this.context.status === 'active') {
      return
    }
    this.context = agentSessionContextService.confirmNativeAdmission(this.context.id)?.activated ?? this.context
    this.target = { ...this.target, kind: 'resume', context: this.context }
  }

  protected begin(input: string | AgentRuntimeUserInput, resume = this.nativeThreadId) {
    const inputId = typeof input === 'string' ? input : input.message.id
    if (this.closed || this.active) throw new Error('Local agent connection is unavailable')
    if (
      (!this.context || (resume && this.context.nativeThreadId !== resume)) &&
      !this.claimLocalContext(inputId, resume)
    )
      throw new Error('Local agent binding changed before input was admitted')
    if (typeof input !== 'string' && input.context?.length && this.context)
      bindNativeInput(this.sessionId, this.context.id, input.message)
    this.activeSource = this.openSource()
    this.active = true
    this.turnHasProductInput = typeof input !== 'string'
    this.unattendedDenial = undefined
    this.turnAbort = new AbortController()
    this.turnDone = new Promise((resolve) => {
      this.completeTurn = resolve
    })
    this.tools.clear()
    return this.activeSource
  }
  protected continueSource() {
    this.endContent()
    this.activeSource = this.openSource()
  }
  protected openSource(
    toolOwner?: Extract<AgentRuntimeEvent, { type: 'message-projection' }>['toolOwner']
  ): LocalSource {
    const context = this.context
    if (!context) throw new Error('Local turn has no execution context')
    const id = runtimeId<'item'>(randomUUID())
    const ref: ItemRef = {
      id,
      session: { id: runtimeId(context.id), backendId: runtimeId(contextRuntimeBackendKey(context)) }
    }
    this.events.push({
      type: 'message-projection',
      projection: {
        contextId: context.id,
        messages: [{ id, role: 'assistant', parts: [] }],
        live: [id],
        removed: [],
        replaces: {}
      },
      toolOwner
    })
    return { ref, contextId: context.id, nextPart: 0 }
  }
  protected get source(): LocalSource {
    if (!this.activeSource) throw new Error('Content outside a local turn')
    return this.activeSource
  }
  protected editPart(edit: RuntimePartEdit, source = this.source) {
    this.events.push({ type: 'message.parts', ref: source.ref, contextId: source.contextId, changes: [edit] })
  }
  protected putData(
    value: Extract<RuntimePartEdit, { type: 'put' }>['value'],
    part = this.source.nextPart++,
    source = this.source
  ) {
    this.editPart({ type: 'put', part, value }, source)
    return part
  }
  protected endContent() {
    if (this.contentPart) this.editPart({ type: 'finish', part: this.contentPart.part })
    this.contentPart = undefined
  }
  protected content(delta: string, type: 'text' | 'reasoning' = 'text', providerMetadata?: SharedV3ProviderMetadata) {
    if (!this.active || !delta) return
    this.confirmPendingAdmission()
    if (this.contentPart?.type !== type) {
      this.endContent()
      this.contentPart = { type, part: this.source.nextPart++ }
      this.editPart({ type: 'open', kind: type, part: this.contentPart.part, providerMetadata })
    }
    this.editPart({ type: 'append', part: this.contentPart.part, text: delta })
  }
  protected finish(error?: unknown, finishReason: FinishReason | 'cancelled' = 'stop', publish = true) {
    if (!this.active) return
    const admittedProductInput = this.turnHasProductInput
    this.active = false
    this.turnHasProductInput = false
    this.turnAbort.abort()
    this.completeTurn?.()
    this.endContent()
    this.tools.clear()
    this.activeSource = undefined
    if (!error && finishReason !== 'cancelled' && this.unattendedDenial) error = new Error(this.unattendedDenial)
    if (error && isLocalAgentAuthenticationError(error)) {
      this.authFailed = true
      application.getExisting?.('LocalAgentAuthService')?.recordAuthenticationFailure(this.config)
    } else if (!error && finishReason !== 'cancelled') {
      application.getExisting?.('LocalAgentAuthService')?.clearAuthenticationFailure(this.config)
    }
    if (!publish) return
    if (!error) this.confirmPendingAdmission(admittedProductInput)
    if (error) this.events.push({ type: 'error', error })
    else {
      this.events.push({
        type: 'turn-complete',
        ...(finishReason === 'cancelled' ? { status: 'paused' } : { finishReason })
      })
    }
  }
  protected tool(
    id: string,
    name: string,
    input: unknown,
    update = false,
    callProviderMetadata?: SharedV3ProviderMetadata
  ) {
    const previous = this.tools.get(id)
    if (previous && !update) return
    const resolvedMeta = callProviderMetadata ?? previous?.callProviderMetadata
    this.publishToolPart(
      {
        type: 'dynamic-tool',
        toolCallId: id,
        toolName: name,
        state: 'input-available',
        input,
        ...(resolvedMeta && { callProviderMetadata: resolvedMeta })
      },
      input
    )
  }
  protected publishToolPart(value: DynamicToolUIPart, pendingInput?: unknown) {
    this.confirmPendingAdmission()
    const previous = this.tools.get(value.toolCallId)
    const source = previous?.source ?? this.source
    const part = previous?.part ?? source.nextPart++
    const prevCherry =
      previous?.callProviderMetadata?.cherry && typeof previous.callProviderMetadata.cherry === 'object'
        ? previous.callProviderMetadata.cherry
        : undefined
    const nextCherry =
      value.callProviderMetadata?.cherry && typeof value.callProviderMetadata.cherry === 'object'
        ? value.callProviderMetadata.cherry
        : undefined
    const resolvedMeta =
      value.callProviderMetadata || previous?.callProviderMetadata
        ? {
            ...previous?.callProviderMetadata,
            ...value.callProviderMetadata,
            ...((prevCherry || nextCherry) && { cherry: { ...prevCherry, ...nextCherry } })
          }
        : undefined
    const normalizedValue = resolvedMeta ? { ...value, callProviderMetadata: resolvedMeta } : value
    this.tools.set(value.toolCallId, {
      part,
      source,
      name: value.toolName,
      input: pendingInput,
      ...(resolvedMeta && { callProviderMetadata: resolvedMeta })
    })
    this.editPart({ type: 'put', part, value: normalizedValue }, source)
  }
  protected result(id: string, output: unknown, failed = false, resultProviderMetadata?: SharedV3ProviderMetadata) {
    const slot = this.tools.get(id)
    if (!slot) return
    const identity = {
      type: 'dynamic-tool' as const,
      toolName: slot.name,
      toolCallId: id,
      input: slot.input,
      ...(slot.callProviderMetadata && { callProviderMetadata: slot.callProviderMetadata }),
      resultProviderMetadata
    }
    this.publishToolPart(
      failed
        ? {
            ...identity,
            state: 'output-error',
            errorText: typeof output === 'string' ? output : JSON.stringify(output)
          }
        : { ...identity, state: 'output-available', output },
      slot.input
    )
  }
  protected denyUnattendedRequest(): { approved: false; reason: string } {
    const reason = 'The local agent requested approval or user input during a scheduled task'
    if (this.active) this.unattendedDenial = reason
    return { approved: false, reason }
  }

  protected async elicit(
    message: string,
    schema: unknown,
    agentName: string,
    requestSignal: AbortSignal,
    toolCallId?: string
  ) {
    const parsed = ElicitationFormSchema.safeParse(schema)
    if (!parsed.success) throw new RangeError('Unsupported elicitation schema')
    let validator: ReturnType<typeof elicitationValidator>
    try {
      validator = elicitationValidator(parsed.data)
    } catch {
      throw new RangeError('Invalid elicitation schema')
    }
    const questions = elicitationQuestionSlots(parsed.data).map(({ id, field, otherField }) => {
      const options = elicitationChoices(field)
      return {
        id,
        question: field.title ?? id,
        header: field.title ?? id,
        options,
        multiSelect: field.type === 'array',
        ...(options.length > 0 && !otherField && { allowCustomAnswer: false })
      }
    })
    const id = toolCallId ?? randomUUID()
    const input = {
      questions: questions.length
        ? questions
        : [{ question: message, header: message, options: [], multiSelect: false }],
      elicitation: {
        schema: parsed.data,
        message: message,
        agentName: agentName
      }
    }
    const turn = this.turnAbort.signal
    const signal = AbortSignal.any([turn, requestSignal])
    const answer = await this.approve(id, 'AskUserQuestion', input, signal, {
      canonicalTool: {
        kind: 'ask_user_question',
        rawName: 'AskUserQuestion',
        questions: input.questions,
        metadata: { elicitation: input.elicitation }
      }
    })
    const validated = validator.safeParse(answer.updatedInput?.elicitationContent)
    const action =
      signal.aborted || this.abort.signal.aborted || answer.updatedInput?.elicitationAction === 'cancel'
        ? 'cancel'
        : !answer.approved
          ? 'decline'
          : validated.success
            ? 'accept'
            : 'cancel'
    const outcome =
      action === 'accept' ? ({ action, content: validated.data as ElicitationContent } as const) : ({ action } as const)
    if (this.active && !turn.aborted)
      this.result(id, {
        ...input,
        answers: action === 'accept' ? answer.updatedInput?.answers : {},
        elicitationOutcome: outcome
      })
    return outcome
  }

  protected approve(
    id: string,
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    options?: {
      approval?: ToolApprovalPrompt
      canonicalTool?: CanonicalToolCall
      providerMetadata?: SharedV3ProviderMetadata
    }
  ): Promise<DispatchDecision> {
    const previousMeta = this.tools.get(id)?.callProviderMetadata ?? options?.providerMetadata
    const providerMetadata =
      options?.approval || options?.canonicalTool
        ? buildCherryProviderMetadata(
            {
              ...(options.canonicalTool && { canonicalTool: options.canonicalTool }),
              ...(options.approval && { approval: options.approval })
            },
            previousMeta
          )
        : previousMeta
    this.tool(id, name, input, true, providerMetadata)
    if (this.headless) {
      const denial = this.denyUnattendedRequest()
      this.result(id, denial.reason, true)
      return Promise.resolve(denial)
    }
    const approvalId = randomUUID()
    const turn = this.turnAbort.signal
    const contextId = this.source.contextId
    return new Promise((resolve) => {
      if (
        toolApprovalRegistry.register({
          approvalId,
          sessionId: this.sessionId,
          toolCallId: id,
          toolName: name,
          originalInput: input,
          contextId,
          ...(providerMetadata !== undefined && { providerMetadata }),
          signal: AbortSignal.any([this.abort.signal, turn, ...(signal ? [signal] : [])]),
          resolve: (decision) => {
            if (signal?.aborted && !turn.aborted && !this.abort.signal.aborted)
              this.events.push({ type: 'tool-approval-withdrawn', contextId, toolCallId: id, approvalId })
            resolve(decision)
          }
        })
      ) {
        this.events.push({
          type: 'tool-approval-request',
          request: {
            approvalId,
            toolCallId: id,
            toolName: name,
            input,
            presentation: 'stream',
            ...(providerMetadata && { providerMetadata })
          }
        })
      }
    })
  }
  protected dispose() {
    this.pendingForkIdentity = undefined
    this.closed = true
    this.abort.abort()
    this.events.close()
  }
}
