import type { ResourceLease } from '@cherrystudio/agent-runtime'
import {
  bindCursorSteer,
  completeCursorCompaction,
  openCursorSession,
  sendCursorTurn,
  type Run,
  type SDKAgent
} from '@cherrystudio/agent-runtime-cursor'
import { CURSOR_PERMISSION_MODES, resolveCursorModelId } from '@cherrystudio/agent-runtime-cursor/cli'
import { projectCursorToolCall } from '@cherrystudio/agent-runtime-cursor/tools'
import { stripCanonicalToolOutput } from '@cherrystudio/agent-runtime/tools'
import { projectBuiltinToolCall } from '@main/utils/builtinToolAdapter'
import { getShellEnv } from '@main/utils/shellEnv'
import type { LocalAgentRuntime } from '@shared/ai/localAgent'
import { buildCherryProviderMetadata } from '@shared/data/types/uiParts'

import type { LocalLaunchTarget } from '../../agentSession/localContext'
import { acquireLocalAgentBrowserLease } from '../../mcp/localAgentBrowserBridge'
import {
  acquireLocalAgentCapabilityLeases,
  type LocalAgentCapabilityLeases
} from '../../mcp/localAgentCapabilityBridge'
import type { LocalAgentBrowserLease } from '../../mcp/LocalAgentMcpBridgeService'
import type { AttachedLocalSkillDescriptor } from '../../mcp/servers/localAgentSkillsServer'
import {
  extractSystemPromptText,
  planFallbackSystemPrompt,
  type PlannedFallbackSystemPrompt
} from '../fallbackSystemPrompt'
import { LocalAgentSessionRestoreError } from '../LocalAgentSessionRestoreError'
import { expandCustomLocalSkillPrompt } from '../localAgentSkillMount'
import { LocalConnection } from '../LocalConnection'
import { localContent } from '../localContent'
import { withRuntimeSkillPrompt } from '../skillCommands'
import type { AgentRuntimeInput, AgentRuntimeUserInput, LocalRuntimeConnectInput } from '../types'
import { cursorCredentialSelection } from './cursorDriver'

export class CursorConnection extends LocalConnection {
  private agent?: ResourceLease<SDKAgent>
  private defaultModel?: Awaited<ReturnType<typeof openCursorSession>>['defaultModel']
  private modelForEffort?: NonNullable<Awaited<ReturnType<typeof openCursorSession>>['effort']>['modelFor']
  private browser?: LocalAgentBrowserLease
  private capabilityLeases?: LocalAgentCapabilityLeases
  private pendingFallbackSystemPrompt?: PlannedFallbackSystemPrompt
  private readonly extras: {
    systemPrompt?: LocalRuntimeConnectInput['systemPrompt']
    knowledgeBaseIds?: readonly string[]
    attachedSkills?: readonly AttachedLocalSkillDescriptor[]
    useSkillBridge?: boolean
  }

  constructor(
    sessionId: string,
    agentId: string,
    config: LocalAgentRuntime,
    target: LocalLaunchTarget,
    headless = false,
    extras: {
      systemPrompt?: LocalRuntimeConnectInput['systemPrompt']
      knowledgeBaseIds?: readonly string[]
      attachedSkills?: readonly AttachedLocalSkillDescriptor[]
      useSkillBridge?: boolean
      profileSignature?: string
      profileSignatureWithoutFact?: string
    } = {}
  ) {
    super(sessionId, agentId, config, target, headless, {
      profileSignature: extras.profileSignature,
      profileSignatureWithoutFact: extras.profileSignatureWithoutFact
    })
    this.extras = extras
  }
  private get mode() {
    const currentValue = this.localSessionInfo.mode?.currentValue
    return (
      CURSOR_PERMISSION_MODES.options.find(({ value }) => value === currentValue) ?? CURSOR_PERMISSION_MODES.options[0]
    )
  }
  private pendingRun?: Promise<Run>
  private steerInput?: NonNullable<AgentRuntimeInput['steer']>
  private hasContextUsageReading = false

  get threadInput(): AgentRuntimeInput | undefined {
    return this.steerInput && { steer: this.steerInput }
  }

  get compact() {
    const agent = this.agent?.resource
    if (!agent?.summarize || this.headless || this.closed) return
    return async () => {
      if (this.pendingRun) throw new Error('Cursor already has an active run')
      const run = (this.pendingRun = agent.summarize())
      try {
        return await completeCursorCompaction(await run)
      } finally {
        this.pendingRun = undefined
      }
    }
  }

  async start(cwd: string, resume?: string): Promise<this> {
    this.abort.signal.throwIfAborted()
    const model = resolveCursorModelId(this.config.nativeModel)
    this.localSessionInfo.activeModel = { id: model }
    this.localSessionInfo.images = true
    this.localSessionInfo.resume = true
    if (!this.headless)
      this.localSessionInfo.mode = { ...CURSOR_PERMISSION_MODES, options: [...CURSOR_PERMISSION_MODES.options] }
    this.supportedCommands = []
    this.browser = await acquireLocalAgentBrowserLease({
      sessionId: this.sessionId,
      agentId: this.agentId,
      config: this.config,
      headless: this.headless,
      signal: this.abort.signal,
      permissionMode: () => this.mode.permissionMode
    })
    this.abort.signal.throwIfAborted()
    this.capabilityLeases = await acquireLocalAgentCapabilityLeases({
      sessionId: this.sessionId,
      agentId: this.agentId,
      headless: this.headless,
      signal: this.abort.signal,
      selectedKnowledgeBaseIds: this.extras.knowledgeBaseIds,
      permissionMode: () => this.mode.permissionMode,
      attachedSkills: this.extras.attachedSkills,
      includeSkillBridge: Boolean(this.extras.useSkillBridge)
    })
    if (!resume || this.context) {
      this.pendingFallbackSystemPrompt = planFallbackSystemPrompt({
        promptText: extractSystemPromptText(this.extras.systemPrompt),
        isResume: Boolean(resume),
        previousHash: resume ? this.context?.runtimeMeta?.injectedPromptHash : undefined
      })
    }
    const mcpServers = Object.fromEntries(
      this.capabilityLeases.leases.map((lease) => [
        lease.name,
        { type: 'http' as const, url: lease.url, headers: lease.headers }
      ])
    )
    this.abort.signal.throwIfAborted()
    const { agent, effort, lease, defaultModel } = await openCursorSession({
      cwd,
      env: this.config.env,
      readShellEnv: getShellEnv,
      credential: cursorCredentialSelection(this.config),
      model,
      agentId: resume,
      headless: this.headless,
      signal: this.abort.signal,
      browser: this.browser && { type: 'http', url: this.browser.url, headers: this.browser.headers },
      ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {})
    }).catch((error: unknown) => {
      if (resume && error instanceof Error && 'code' in error && error.code === 'agent_not_found')
        throw new LocalAgentSessionRestoreError(error.message, { cause: error })
      throw error
    })
    if (this.closed || (resume && agent.agentId !== resume)) {
      await lease.release()
      this.abort.signal.throwIfAborted()
      throw new LocalAgentSessionRestoreError('Cursor returned a different session')
    }
    this.agent = lease
    if (agent.model) this.localSessionInfo.activeModel = { id: agent.model.id }
    this.modelForEffort = effort?.modelFor
    this.defaultModel = defaultModel
    this.localSessionInfo.thoughtLevel = effort?.control
    this.publishResumeToken(agent.agentId)
    return this
  }

  async setMode(id: string, value: string) {
    const mode = this.localSessionInfo.mode
    const selected = CURSOR_PERMISSION_MODES.options.find((option) => option.value === value)
    if (this.headless || this.closed || this.active || !mode || id !== mode.id || !selected)
      throw new Error('Cursor mode is unavailable')
    this.localSessionInfo.mode = { ...mode, currentValue: selected.value }
    this.events.push({ type: 'local-session-info', info: { ...this.localSessionInfo } })
    return this.localSessionInfo
  }

  async setThoughtLevel(id: string, value: string) {
    const effort = this.localSessionInfo.thoughtLevel
    if (
      this.headless ||
      this.closed ||
      this.active ||
      effort?.id !== id ||
      !effort.options.some((option) => option.value === value)
    )
      throw new Error('Cursor effort is unavailable')
    this.localSessionInfo.thoughtLevel = { ...effort, currentValue: value }
    this.events.push({ type: 'local-session-info', info: { ...this.localSessionInfo } })
    return this.localSessionInfo
  }

  private async expandSkillMessage(rawMessage: AgentRuntimeUserInput['message']) {
    const customExpanded = await expandCustomLocalSkillPrompt(
      rawMessage,
      this.extras.attachedSkills,
      Boolean(this.extras.useSkillBridge)
    )
    return customExpanded !== rawMessage ? customExpanded : withRuntimeSkillPrompt(this.sessionId, rawMessage)
  }

  async send(input: AgentRuntimeUserInput) {
    const message = await this.expandSkillMessage(input.message)
    const parts = await localContent({ ...input, message }, true)
    const baseText = parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
    const fallbackPrompt = this.pendingFallbackSystemPrompt
    const prompt = {
      text: fallbackPrompt ? `${fallbackPrompt.block}${baseText}` : baseText,
      images: parts.flatMap((part) => (part.type === 'image' ? [{ data: part.data, mimeType: part.mimeType }] : []))
    }
    const agent = this.agent?.resource
    if (!agent) throw new Error('Cursor SDK session is unavailable')
    this.begin(input)
    const signal = AbortSignal.any([this.abort.signal, this.turnAbort.signal])
    let lastModelCall: { id: string; inputTokens: number } | undefined
    try {
      const effort = this.localSessionInfo.thoughtLevel
      this.pendingRun = sendCursorTurn(
        agent,
        prompt,
        this.mode.value,
        {
          modelCallCompleted: (id, inputTokens) => {
            if (!signal.aborted && Number.isFinite(inputTokens) && inputTokens >= 0) lastModelCall = { id, inputTokens }
          },
          append: (kind, text) => {
            if (!signal.aborted) this.content(text, kind)
          },
          toolStarted: (id, name, args, toolCall) => {
            if (!signal.aborted && !this.tools.has(id)) {
              this.endContent()
              const canonicalTool = projectBuiltinToolCall(name, args) ?? projectCursorToolCall(toolCall)
              this.tool(id, name, args, false, buildCherryProviderMetadata({ canonicalTool }))
            }
          },
          toolCompleted: (id, output, failed, toolCall) => {
            if (signal.aborted) return
            const slot = this.tools.get(id)
            if (slot) {
              const rawCanonical =
                projectBuiltinToolCall(slot.name, slot.input, output) ?? projectCursorToolCall(toolCall)
              const canonicalTool = stripCanonicalToolOutput(rawCanonical)
              this.tool(id, slot.name, slot.input, true, buildCherryProviderMetadata({ canonicalTool }))
            }
            this.result(id, output, failed)
          },
          compactionStarted: () => {
            if (!signal.aborted) this.events.push({ type: 'compaction-start', trigger: 'auto' })
          },
          compactionFinished: ({ failed, fallback, summary }) => {
            if (signal.aborted) return
            if (failed) {
              this.events.push({ type: 'compaction-error', error: 'Cursor compaction failed' })
              return
            }
            this.events.push({
              type: 'compaction-complete',
              anchor: {
                status: 'done',
                phase: 'agent-session',
                trigger: 'auto',
                completedAt: new Date().toISOString(),
                ...(!fallback && summary && { summary })
              }
            })
          }
        },
        effort ? this.modelForEffort?.(effort.currentValue) : this.defaultModel
      )
      const run = await this.pendingRun
      const steer = bindCursorSteer(run, (inputId) => {
        const contextId = this.contextId
        if (!this.active || signal.aborted || !contextId) return false
        this.endContent()
        this.events.push({ type: 'input-state', contextId, input: { inputId, facts: ['accepted', 'placed'] } })
        this.events.push({ type: 'steer-boundary', inputIds: [inputId] })
        this.continueSource()
        return true
      })
      if (steer && !this.headless)
        this.steerInput = {
          whenIdle: 'reject',
          submit: async ({ inputId, message }) => {
            const prompt = await this.expandSkillMessage(message)
            const parts = (prompt.data.parts ?? []).filter(({ type }) => type !== 'data-knowledge-scope')
            if (signal.aborted || !parts.length || parts.some(({ type }) => type !== 'text'))
              return {
                status: 'rejected',
                inputId,
                error: {
                  operation: 'steer',
                  code: 'unavailable',
                  message: 'Cursor steer requires a running turn and text input'
                }
              }
            const text = parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
            return steer({ inputId, text })
          }
        }
      const completed = await run.wait()
      const model = completed.model?.id ?? agent.model?.id ?? this.localSessionInfo.activeModel?.id ?? null
      if (completed.usage) {
        this.events.push({
          type: 'local-turn-usage',
          summary: {
            nativeSessionId: agent.agentId,
            model,
            reportedAt: Date.now(),
            correlation: 'unknown',
            usage: completed.usage
          }
        })
      }
      if (lastModelCall) {
        this.hasContextUsageReading = true
        this.events.push({
          type: 'context-usage',
          result: {
            status: 'confirmed',
            value: {
              model: model ?? '',
              revision: lastModelCall.id,
              basis: 'last-request',
              used: { tokens: lastModelCall.inputTokens, precision: 'reported' }
            }
          }
        })
      } else if (!this.hasContextUsageReading) {
        this.hasContextUsageReading = true
        this.events.push({
          type: 'context-usage',
          result: {
            status: 'unsupported',
            error: {
              operation: 'contextUsage',
              code: 'unsupported',
              message: 'This agent does not report context usage'
            }
          }
        })
      }
      if (completed.status === 'error') throw new Error(completed.error?.message || 'Cursor run failed')
      if (fallbackPrompt && completed.status !== 'cancelled' && !signal.aborted) {
        this.pendingFallbackSystemPrompt = undefined
        this.commitFallbackSystemPromptHash(fallbackPrompt.nextHash)
      }
      this.finish(undefined, completed.status === 'cancelled' || signal.aborted ? 'cancelled' : 'stop')
    } catch (error) {
      if (signal.aborted) this.finish(undefined, 'cancelled')
      else this.finish(error)
    } finally {
      this.steerInput = undefined
      this.pendingRun = undefined
    }
  }

  protected async stop() {
    try {
      const run = await this.pendingRun?.catch(() => undefined)
      if (run?.status === 'running') {
        await run.cancel()
        await run.wait()
      }
    } finally {
      await this.agent?.release()
      await Promise.all([this.browser?.dispose(), this.capabilityLeases?.dispose()])
    }
  }
}
