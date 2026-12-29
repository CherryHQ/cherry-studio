import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'

import {
  query,
  type Query,
  type SDKAssistantMessage,
  type SDKMessage,
  type SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'

import {
  cloneHistoryData,
  leaseResource,
  type ResourceLease,
  runtimeId,
  type CompactThread,
  type InputFact,
  type InputId,
  type InputState,
  type ProductInputState,
  type ObservationPayload,
  type Observation,
  type OperationResult,
  type Subagent,
  type Thread,
  type ThreadContextUsage,
  type SubmitResult
} from '@cherrystudio/agent-runtime'
import { spawnAgentChild } from '@cherrystudio/agent-runtime/stdio'

import { readArchive, type NativeArchiveEntry } from './archive'
import { normalizeContextUsage } from './contextUsage'
import { claudeThread, isCommandLifecycle, isUuid, rejected, runtimeError } from './identity'
import { ClaudeProjection } from './projection'
import type {
  ClaudeArchive,
  ClaudeCodeRuntimeOptions,
  ClaudeCommandLifecycle,
  ClaudeSessionOptions,
  ClaudeThreadHandle
} from './types'

/**
 * True for the synthetic `ENOENT` cross-spawn emits on Windows when the real
 * command cannot be resolved: the shell (`cmd.exe`) has a pid and its `exit`
 * is replaced by an `error` with `syscall: 'spawn <original command>'`, even
 * though the runtime executable never launched.
 */
function isSyntheticSpawnEnoent(error: Error): boolean {
  const errno = error as NodeJS.ErrnoException
  return errno.code === 'ENOENT' && typeof errno.syscall === 'string' && errno.syscall.startsWith('spawn ')
}

interface Task {
  sessionId: string
  agent: boolean
  parentId?: string | null
  runId?: string
  terminal?: boolean
  origin?: Subagent['origin']
}
interface Input {
  uuid: string
  steer: boolean
  boundary?: boolean
  projection: ClaudeProjection
  state: ProductInputState
}
interface Compaction {
  id: ReturnType<typeof randomUUID>
  sessionId: string
  content: string
  stage: 'checking' | 'queued' | 'dispatched' | 'started'
  boundaryId?: string
  failure?: string
  readonly completion: ReturnType<CompactThread>
  finish: (result: Awaited<ReturnType<CompactThread>>) => void
}

// An implicit default and an explicit CLAUDE_CONFIG_DIR can select different macOS Keychain accounts.
function childEnvironment(env: ClaudeSessionOptions['env'], configDir: string) {
  const childEnv: Record<string, string | undefined> = { ...env, CLAUDE_CONFIG_DIR: configDir }
  const home = (process.platform === 'win32' ? env?.USERPROFILE : env?.HOME) || homedir()
  if (!env?.CLAUDE_CONFIG_DIR && path.resolve(configDir) === path.join(home, '.claude'))
    delete childEnv.CLAUDE_CONFIG_DIR
  return childEnv
}

export class ClaudeOwner {
  readonly projections = new Map<string, ClaudeProjection>()
  private readonly tasks = new Map<string, Task>()
  private readonly toolOwners = new Map<string, ClaudeProjection>()
  private readonly inputs = new Map<string, Input>()
  private readonly nativeInputIds = new Map<InputId, string>()
  private readonly queue: { input: Input; message: SDKUserMessage; resolve: (result: SubmitResult) => void }[] = []
  private compaction?: Compaction
  private wake?: () => void
  private readonly contextWindows = new Map<string, number>()
  private contextEpoch = 0
  private contextRead = 0
  private contextModel?: string
  private liveInputUsage: Partial<
    Pick<
      SDKAssistantMessage['message']['usage'],
      'input_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens'
    >
  > = {}
  private queryLease?: ResourceLease<Query>
  private get sdk() {
    return this.queryLease?.resource
  }
  private pump?: Promise<void>
  private exited = false
  private drained = false
  private exit?: Promise<void>
  private closing = false
  private lost = false
  private resetFrom?: string
  private activeSession: string
  private readonly archives = new Map<string, ClaudeArchive>()
  private reading?: Promise<boolean>
  private buffered?: SDKMessage[]
  private knownSkills?: ReadonlySet<string>

  constructor(
    private readonly runtime: ClaudeCodeRuntimeOptions,
    private readonly config: ClaudeSessionOptions,
    sessionId: string,
    private readonly fresh: boolean,
    private readonly report: (error: unknown) => void,
    private readonly bind: (sessionId: string) => void
  ) {
    this.activeSession = sessionId
    this.projection(sessionId)
  }

  setKnownSkills(skills: ReadonlySet<string>): void {
    this.knownSkills = skills
  }

  projection(sessionId: string, agentId?: string): ClaudeProjection {
    const thread = claudeThread(this.runtime.backendId, sessionId, agentId)
    let projection = this.projections.get(thread.id)
    if (!projection) {
      projection = new ClaudeProjection(thread, this.report, () => this.knownSkills)
      this.projections.set(thread.id, projection)
    }
    return projection
  }

  lookupInput(thread: Thread, inputId: InputId) {
    const input = this.inputs.get(this.nativeInputIds.get(inputId) ?? inputId)
    return input?.projection.thread.id === thread.id && input.state.inputId === inputId ? input.state : undefined
  }

  private async *inputStream(): AsyncGenerator<SDKUserMessage> {
    while (!this.closing && !this.lost) {
      const compaction = this.compaction
      if (compaction?.stage === 'queued') {
        compaction.stage = 'dispatched'
        yield {
          type: 'user',
          uuid: compaction.id,
          message: { role: 'user', content: compaction.content },
          priority: 'later',
          parent_tool_use_id: null,
          session_id: compaction.sessionId
        }
        continue
      }
      const queued = this.queue.shift()
      if (!queued) {
        await new Promise<void>((resolve) => {
          this.wake = resolve
        })
        continue
      }
      const { input, message, resolve } = queued
      if (input.projection.thread.id !== this.activeSession || this.resetFrom) {
        resolve({ ...rejected('submit', 'closed'), inputId: input.state.inputId })
        continue
      }
      this.inputFacts(input, ['dispatch-started'])
      resolve({
        status: 'acknowledged',
        inputId: input.state.inputId,
        nativeInput: input.state.nativeInput,
        facts: input.state.facts
      })
      yield message
    }
  }

  connect(
    projection: ClaudeProjection,
    warm?: Parameters<ClaudeThreadHandle['claude']['start']>[0]
  ): OperationResult<void> {
    if (this.closing || this.lost || this.resetFrom || projection.thread.id !== this.activeSession)
      return rejected('start', 'closed')
    if (warm && this.sdk) return rejected('start', 'already-started')
    try {
      this.start(warm)
      return { status: 'confirmed', value: undefined }
    } catch (error) {
      this.report(error)
      return rejected('start', 'native-start-failed')
    }
  }

  async control<T>(
    projection: ClaudeProjection,
    operation: string,
    invoke: (query: Query) => Promise<T>
  ): Promise<OperationResult<T>> {
    const started = this.connect(projection)
    if (started.status !== 'confirmed') return rejected(operation, 'closed')
    try {
      return { status: 'confirmed', value: await invoke(this.sdk!) }
    } catch (error) {
      this.report(error)
      return { status: 'unknown', error: runtimeError(operation, 'native-error') }
    }
  }

  private contextBudget(model: string) {
    const declared = this.runtime.contextWindow
    const normalize = (id: string) => id.replace(/\[1m\]$/i, '')
    if (declared && normalize(declared.model) === normalize(model)) return declared
    return { tokens: this.contextWindows.get(model), outputReservation: undefined }
  }

  async contextUsage(projection: ClaudeProjection): Promise<OperationResult<ThreadContextUsage>> {
    if (this.closing || this.lost || this.resetFrom || projection.thread.id !== this.activeSession)
      return rejected('contextUsage', 'closed')
    if (!this.sdk) return { status: 'unknown', error: runtimeError('contextUsage', 'not-connected') }
    const epoch = this.contextEpoch
    const read = ++this.contextRead
    let result: OperationResult<ThreadContextUsage>
    try {
      const native = await this.sdk.getContextUsage()
      const budget = this.contextBudget(native.model)
      const value = normalizeContextUsage(native, budget.tokens, budget.outputReservation)
      result = {
        status: 'confirmed',
        value: { ...value, revision: `${this.activeSession}:${epoch}:${value.revision}` }
      }
    } catch (error) {
      this.report(error)
      result = { status: 'unknown', error: runtimeError('contextUsage', 'native-error') }
    }
    if (this.closing || this.lost || this.resetFrom) return rejected('contextUsage', 'closed')
    if (epoch !== this.contextEpoch || read !== this.contextRead || projection.thread.id !== this.activeSession)
      return { status: 'unknown', error: runtimeError('contextUsage', 'context-changed') }
    if (JSON.stringify(projection.feed.snapshot.contextUsage) !== JSON.stringify(result))
      projection.publish([{ type: 'context.changed', result }])
    return result
  }

  private start(warm?: Parameters<ClaudeThreadHandle['claude']['start']>[0]): void {
    if (this.sdk) return
    const nativeSpawn = this.config.spawnClaudeCodeProcess
    if (warm)
      this.exit = warm.exited.then(() => {
        this.exited = true
      })
    const sdk = warm
      ? warm.query.query(this.inputStream())
      : query({
          prompt: this.inputStream(),
          options: {
            ...this.config,
            env: childEnvironment(this.config.env, this.runtime.configDir),
            sessionId: this.fresh ? this.activeSession : undefined,
            resume: this.fresh ? undefined : this.activeSession,
            persistSession: true,
            includePartialMessages: true,
            forwardSubagentText: true,
            spawnClaudeCodeProcess: (options) => {
              const child = nativeSpawn
                ? nativeSpawn(options)
                : spawnAgentChild(options.command, options.args, {
                    cwd: options.cwd,
                    env: options.env,
                    signal: options.signal
                  })
              if (!nativeSpawn && 'stderr' in child) {
                const stderr = child.stderr as NodeJS.ReadableStream
                stderr.on('data', (data: Buffer) => this.config.stderr?.(data.toString()))
              }
              this.exit = new Promise<void>((resolve) => {
                const finish = () => {
                  child.off('exit', finish)
                  child.off('error', onError)
                  this.exited = true
                  resolve()
                }
                const onError = (error?: Error) => {
                  // The synthetic cross-spawn ENOENT arrives with a shell pid but
                  // no `exit` event, so it must settle the exit barrier too.
                  if (
                    !('pid' in child) ||
                    child.pid === undefined ||
                    (error !== undefined && isSyntheticSpawnEnoent(error))
                  )
                    finish()
                }
                if (child.exitCode !== null || child.signalCode) finish()
                else {
                  child.once('exit', finish)
                  child.once('error', onError)
                }
              })
              return child
            }
          }
        })
    this.queryLease = leaseResource('isolated', { ownership: 'owned', resource: sdk, close: async () => sdk.close() })
    this.pump = (async () => {
      try {
        for await (const message of sdk) {
          if (this.buffered) this.buffered.push(message)
          else await this.consume(message)
        }
      } catch (error) {
        if (!this.closing) this.report(error)
      } finally {
        this.lost = true
        this.wake?.()
        if (this.reading) await this.reading.catch(this.report)
        this.failPending()
        this.drained = true
        if (!this.closing) {
          for (const projection of this.projections.values()) {
            await projection.close()
            projection.publish([
              { type: 'gap', reason: 'disconnected' },
              { type: 'activity.changed', activity: { state: 'unknown' } }
            ])
            projection.feed.close('source-lost')
          }
        }
      }
    })()
  }

  submit(
    projection: ClaudeProjection,
    inputId: InputId,
    content: SDKUserMessage['message']['content'],
    policy: 'steer' | 'follow-up'
  ): Promise<SubmitResult> {
    const refuse = (code: string, status: 'rejected' | 'unsupported' = 'rejected'): Promise<SubmitResult> =>
      Promise.resolve({ status, inputId, error: runtimeError('submit', code) })
    if (this.closing || this.lost || this.resetFrom || projection.thread.id !== this.activeSession)
      return refuse('closed')
    if (this.compaction) return refuse('compacting')
    if (this.inputs.has(inputId) || this.nativeInputIds.has(inputId)) return refuse('duplicate-input')
    if (typeof content === 'string' ? !content.trim() : !content.length) return refuse('empty-input')
    try {
      this.start()
    } catch (error) {
      this.report(error)
      return refuse('native-start-failed')
    }
    const uuid = isUuid(inputId) ? inputId : randomUUID()
    return new Promise<SubmitResult>((resolve) => {
      const input: Input = {
        uuid,
        steer: policy === 'steer',
        projection,
        state: { inputId, nativeInput: { session: projection.thread, id: runtimeId<'native-input'>(uuid) }, facts: [] }
      }
      const message: SDKUserMessage = {
        type: 'user',
        uuid,
        // oxlint-disable-next-line no-restricted-globals -- Detach one submitted user content payload before asynchronous SDK consumption.
        message: { role: 'user', content: structuredClone(content) },
        priority: policy === 'steer' ? 'next' : 'later',
        parent_tool_use_id: null,
        session_id: this.activeSession
      }
      if (policy !== 'steer') projection.control.startForegroundInput(uuid)
      if (uuid !== inputId) this.nativeInputIds.set(inputId, uuid)
      this.inputs.set(uuid, input)
      this.queue.push({ input, message, resolve })
      projection.publish([{ type: 'input.changed', input: input.state }])
      this.wake?.()
    })
  }

  async compact(projection: ClaudeProjection, instructions?: string): ReturnType<CompactThread> {
    const state = projection.control.snapshot
    if (this.compaction || this.queue.length || state.active || state.backgroundWorkActive)
      return rejected('compact', 'busy')
    if (this.connect(projection).status !== 'confirmed') return rejected('compact', 'closed')
    const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<CompactThread>>>()
    const operation: Compaction = {
      id: randomUUID(),
      sessionId: this.activeSession,
      content: instructions ? `/compact ${instructions}` : '/compact',
      stage: 'checking',
      completion: promise,
      finish: (result) => {
        if (this.compaction !== operation) return
        this.compaction = undefined
        resolve(result)
      }
    }
    this.compaction = operation
    void this.sdk!.reinitialize()
      .then(({ commands }) => {
        if (this.compaction !== operation) return
        const matches = commands.filter(({ name }) => name === 'compact')
        if (!matches.length || matches.some(({ builtin }) => builtin !== true)) {
          operation.finish({ status: 'unsupported', error: runtimeError('compact', 'unavailable') })
          return
        }
        operation.stage = 'queued'
        this.wake?.()
      })
      .catch((error) => {
        this.report(error)
        operation.finish(rejected('compact', 'command-discovery-failed'))
      })
    return promise
  }

  private async compactionSummary(sessionId: string, boundaryId: string): Promise<string | undefined> {
    const archive = await readArchive(this.runtime.configDir, this.config.cwd, sessionId, boundaryId).catch((error) =>
      this.report(error)
    )
    return archive?.compactionSummary
  }

  private async consumeCompaction(message: SDKMessage | ClaudeCommandLifecycle): Promise<boolean> {
    const operation = this.compaction
    if (
      !operation ||
      !('session_id' in message) ||
      message.session_id !== operation.sessionId ||
      ('agent_id' in message && message.agent_id) ||
      ('parent_tool_use_id' in message && message.parent_tool_use_id)
    )
      return false
    if (message.type === 'system' && message.subtype === 'commands_changed' && !operation.boundaryId) {
      if (operation.stage === 'checking' || operation.stage === 'queued')
        operation.finish(rejected('compact', 'command-changed'))
      else operation.failure = 'command-changed'
      return false
    }
    if (operation.stage !== 'dispatched' && operation.stage !== 'started') return false
    if (isCommandLifecycle(message)) {
      if (message.command_uuid !== operation.id) return false
      if (message.state === 'started') operation.stage = 'started'
      if (message.state === 'cancelled' || message.state === 'discarded' || message.state === 'refused')
        operation.finish(rejected('compact', message.state))
      return true
    }
    if (message.type === 'result' && message.user_message_uuid === operation.id) {
      this.projection(operation.sessionId).publishCompactionUsage(message)
      const failure =
        operation.failure ?? (message.is_error || message.subtype !== 'success' ? 'native-result-error' : undefined)
      if (failure) operation.finish(rejected('compact', failure))
      else if (operation.boundaryId) {
        const summary = await this.compactionSummary(operation.sessionId, operation.boundaryId)
        operation.finish({ status: 'confirmed', value: summary ? { summary } : undefined })
      } else if (operation.stage === 'started' && message.subtype === 'success' && message.local_command)
        operation.finish(rejected('compact', 'not-compacted'))
      else operation.finish({ status: 'unknown', error: runtimeError('compact', 'missing-compaction-boundary') })
      return true
    }
    // Standalone compaction owns root summary traffic until its command result.
    if (message.type === 'assistant' || message.type === 'stream_event') {
      this.projection(operation.sessionId).publishCompactionUsage(message)
      return true
    }
    if (message.type === 'user') return true
    if (message.type !== 'system' || operation.stage !== 'started') return false
    if (message.subtype === 'status' && message.compact_result === 'failed') operation.failure ??= 'native-failed'
    if (message.subtype === 'compact_boundary' && message.compact_metadata.trigger === 'manual') {
      operation.boundaryId = message.uuid
      this.contextEpoch++
      this.projection(operation.sessionId).publish([
        { type: 'context.changed', result: { status: 'unknown', error: runtimeError('contextUsage', 'compacted') } }
      ])
      return true
    }
    return (
      message.subtype === 'local_command_output' ||
      (message.subtype === 'status' &&
        (message.status === 'compacting' || message.status === 'requesting' || !!message.compact_result))
    )
  }

  private inputFacts(
    input: Input,
    facts: readonly InputFact[],
    terminal?: Pick<InputState, 'outcome' | 'error'>
  ): ObservationPayload {
    input.state = { ...input.state, facts: [...new Set([...input.state.facts, ...facts])], ...terminal }
    const event: ObservationPayload = { type: 'input.changed', input: input.state }
    input.projection.publish([event])
    return event
  }

  private failPending(): void {
    const compaction = this.compaction
    if (compaction)
      compaction.finish(
        compaction.stage === 'checking' || compaction.stage === 'queued'
          ? rejected('compact', 'closed')
          : { status: 'unknown', error: runtimeError('compact', 'disconnected') }
      )
    for (const { input, resolve } of this.queue.splice(0))
      resolve({ ...rejected('submit', 'not-dispatched'), inputId: input.state.inputId })
    for (const input of this.inputs.values()) {
      if (!input.state.outcome)
        this.inputFacts(input, [], {
          error: runtimeError(
            'submit',
            input.state.facts.includes('dispatch-started') ? 'delivery-unknown' : 'not-dispatched'
          )
        })
    }
  }

  private relation(id: string, task: Task): void {
    if (!task.agent || task.parentId === undefined) return
    const parent = this.projection(task.sessionId, task.parentId ?? undefined)
    const child = this.projection(task.sessionId, id)
    parent.publish([
      {
        type: 'subagent.upsert',
        subagent: {
          id: runtimeId<'subagent'>(id),
          parent: parent.thread,
          child: child.thread,
          ...(task.origin && { origin: task.origin })
        }
      }
    ])
  }

  private consumeTask(message: Extract<SDKMessage, { type: 'system' }>): boolean {
    if (message.subtype === 'background_tasks_changed') {
      for (const native of message.tasks) {
        if (this.tasks.has(native.task_id)) continue
        const task: Task = {
          sessionId: this.activeSession,
          agent: native.task_type === 'local_agent',
          runId: native.run_id,
          parentId: native.parent_task_id
        }
        this.tasks.set(native.task_id, task)
        if (task.agent) this.projection(task.sessionId, native.task_id)
        this.relation(native.task_id, task)
      }
      return false
    }
    if (!('task_id' in message)) return false
    let task = this.tasks.get(message.task_id)
    if (task?.runId && message.run_id && message.run_id < task.runId) return true
    const newRun = message.run_id !== undefined && message.run_id !== task?.runId
    if (task && newRun) task.terminal = false
    if (message.subtype === 'task_started') {
      const callOwner = message.tool_use_id ? this.toolOwners.get(message.tool_use_id) : undefined
      const callAgent = callOwner?.thread.id.split('/')[1]
      task ??= { sessionId: this.activeSession, agent: message.task_type === 'local_agent' }
      task.agent ||= message.task_type === 'local_agent'
      const call = message.tool_use_id && callOwner?.spawnCall(message.tool_use_id)
      if (call) task.origin ??= { toolCallId: call.toolCallId, description: message.description }
      if (task.parentId === undefined)
        task.parentId =
          message.parent_task_id ??
          (message.spawn_depth === 1
            ? null
            : callOwner
              ? callAgent
                ? decodeURIComponent(callAgent)
                : null
              : undefined)
      this.tasks.set(message.task_id, task)
      this.relation(message.task_id, task)
    }
    if (!task) return false
    if (message.run_id) task.runId = message.run_id
    const child = task.agent ? this.projection(task.sessionId, message.task_id) : undefined
    const events: ObservationPayload[] = []
    if (
      child &&
      message.subtype === 'task_started' &&
      message.is_backgrounded &&
      message.prompt &&
      message.tool_use_id &&
      message.tool_use_id === task.origin?.toolCallId
    ) {
      events.push(...child.startBackgroundTask(message.tool_use_id, message.prompt))
    }
    if (message.subtype === 'task_started' || message.subtype === 'task_progress') {
      if (!task.terminal) events.push({ type: 'activity.changed', activity: { state: 'active' } })
    } else if (
      message.subtype === 'task_notification' ||
      (message.subtype === 'task_updated' && ['completed', 'failed', 'killed'].includes(message.patch.status ?? ''))
    ) {
      task.terminal = true
      events.push({ type: 'activity.changed', activity: { state: 'idle' } })
    }
    child?.publish(events, { source: 'live', message })
    return false
  }

  private async consume(message: SDKMessage | ClaudeCommandLifecycle): Promise<void> {
    if (await this.consumeCompaction(message)) return
    if (isCommandLifecycle(message)) {
      const input = this.inputs.get(message.command_uuid)
      if (input) {
        switch (message.state) {
          case 'queued':
            this.inputFacts(input, ['accepted', 'queued'])
            break
          case 'started':
            this.inputFacts(input, ['accepted'])
            break
          case 'completed':
          case 'cancelled':
          case 'discarded':
          case 'refused':
            break
          default: {
            message satisfies never
          }
        }
        input.projection.publish([], { source: 'live', message })
      }
      return
    }
    if (message.type === 'conversation_reset') {
      this.contextEpoch++
      this.projection(this.activeSession).publish([
        { type: 'context.changed', result: { status: 'unknown', error: runtimeError('contextUsage', 'reset') } }
      ])
      this.resetFrom = this.activeSession
      this.projection(this.activeSession).publish([{ type: 'gap', reason: 'mapping-reset' }], {
        source: 'live',
        message
      })
      return
    }
    if (
      this.resetFrom &&
      ((message.type === 'system' && message.subtype === 'init') ||
        (message.type === 'result' && 'local_command' in message))
    ) {
      if (isUuid(message.session_id) && message.session_id !== this.resetFrom) {
        const old = this.projection(this.resetFrom)
        this.activeSession = message.session_id
        this.bind(message.session_id)
        this.projection(message.session_id)
        this.resetFrom = undefined
        old.publish([], { source: 'live', message })
      }
    }
    if (message.type === 'system' && this.consumeTask(message)) return
    const agentId = 'agent_id' in message ? message.agent_id : undefined
    const task = agentId ? this.tasks.get(agentId) : undefined
    const root = this.projection(task?.sessionId ?? this.activeSession)
    const commandInput =
      message.type === 'result' && 'local_command' in message && message.user_message_uuid
        ? this.inputs.get(message.user_message_uuid)
        : undefined
    const projection =
      commandInput?.projection ?? (agentId ? this.projection(task?.sessionId ?? this.activeSession, agentId) : root)
    if (!agentId && 'parent_tool_use_id' in message && message.parent_tool_use_id) {
      return
    }
    const events: ObservationPayload[] = []
    const nextModel =
      !agentId && message.type === 'system' && message.subtype === 'init'
        ? message.model
        : !agentId && message.type === 'stream_event' && message.event.type === 'message_start'
          ? message.event.message.model
          : undefined
    if (nextModel && nextModel !== this.contextModel) {
      this.contextModel = nextModel
      this.contextEpoch++
      events.push({
        type: 'context.changed',
        result: { status: 'unknown', error: runtimeError('contextUsage', 'model-changed') }
      })
    }
    if (message.type === 'result' && 'modelUsage' in message)
      for (const [model, usage] of Object.entries(message.modelUsage))
        if (usage.contextWindow > 0) this.contextWindows.set(model, usage.contextWindow)
    if (!agentId && message.type === 'stream_event') {
      const event = message.event
      const usage =
        event.type === 'message_start' ? event.message.usage : event.type === 'message_delta' ? event.usage : undefined
      const model = this.contextModel ?? this.config.model
      const budget = model ? this.contextBudget(model) : undefined
      if (event.type === 'message_start') this.liveInputUsage = {}
      if (usage) {
        for (const key of ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const)
          if (usage[key] != null) this.liveInputUsage[key] = usage[key]
      }
      const tokens =
        (this.liveInputUsage.input_tokens ?? 0) +
        (this.liveInputUsage.cache_read_input_tokens ?? 0) +
        (this.liveInputUsage.cache_creation_input_tokens ?? 0)
      if ((event.type === 'message_start' || event.type === 'message_delta') && model && tokens > 0)
        events.push({
          type: 'context.changed',
          result: {
            status: 'confirmed',
            value: {
              model,
              ...(budget?.tokens !== undefined && { contextWindow: budget.tokens }),
              ...(budget?.outputReservation !== undefined && {
                outputReservation: { tokens: budget.outputReservation, precision: 'reported' as const }
              }),
              revision: `${this.activeSession}:${this.contextEpoch}:${message.uuid}`,
              basis: 'last-request',
              used: { tokens, precision: 'reported' }
            }
          }
        })
    }
    const compactedContext =
      !agentId && message.type === 'system' && message.subtype === 'compact_boundary'
        ? { status: 'unknown' as const, error: runtimeError('contextUsage', 'compacted') }
        : undefined
    if (compactedContext) {
      this.contextEpoch++
      events.push({ type: 'context.changed', result: compactedContext })
    }
    if (message.type === 'assistant') {
      events.push(...projection.remove(message.supersedes ?? []))
      events.push(...projection.message(message, { live: !agentId, aborted: message.aborted }))
      for (const block of message.message.content)
        if (block.type === 'tool_use') this.toolOwners.set(block.id, projection)
    } else if (message.type === 'user') {
      events.push(
        ...projection.message(message, {
          inputId: message.uuid ? this.inputs.get(message.uuid)?.state.inputId : undefined
        })
      )
    } else if (message.type === 'stream_event') {
      events.push(...(await projection.partial(message)))
    } else if (message.type === 'system') {
      switch (message.subtype) {
        case 'model_refusal_fallback':
          for (const target of this.projections.values())
            target.publish(target.remove(message.retracted_message_uuids ?? []))
          break
        case 'compact_boundary':
          events.push({ type: 'gap', reason: 'mapping-reset' })
          if (compactedContext) events.push({ ...projection.feed.snapshot, contextUsage: compactedContext })
          break
        case 'permission_denied':
          events.push(...projection.deny(message.tool_use_id, message.message))
          break
        // Native metadata is paired below; task and reset ownership was handled above.
        case 'init':
        case 'task_started':
        case 'task_progress':
        case 'task_updated':
        case 'task_notification':
        case 'background_tasks_changed':
        case 'status':
        case 'api_retry':
        case 'thinking_tokens':
        case 'session_state_changed':
        case 'commands_changed':
        case 'control_request_progress':
        case 'model_refusal_no_fallback':
        case 'local_command_output':
        case 'hook_started':
        case 'hook_progress':
        case 'hook_response':
        case 'plugin_install':
        case 'worker_shutting_down':
        case 'notification':
        case 'files_persisted':
        case 'memory_recall':
        case 'elicitation_complete':
        case 'mirror_error':
        case 'informational':
        case 'session_writes_lost':
          break
        default: {
          message satisfies never
        }
      }
    } else if (message.type === 'result') {
      const content = projection.result(message, !!commandInput)
      if (content.length) {
        events.push(...content)
      }
      events.push({ type: 'activity.changed', activity: { state: 'idle' } })
    } else {
      switch (message.type) {
        // These advisory signals remain available to the host through the native facet.
        case 'tool_progress':
        case 'auth_status':
        case 'tool_use_summary':
        case 'rate_limit_event':
        case 'prompt_suggestion':
          break
        default: {
          message satisfies never
        }
      }
    }
    const steers: string[] = []
    const boundaryInputUuids: string[] = []
    const requesting = message.type === 'system' && message.subtype === 'status' && message.status === 'requesting'
    if (message.type === 'assistant' || message.type === 'stream_event' || message.type === 'result' || requesting) {
      // Request membership precedes streamed content; reply UUIDs may still describe the original turn.
      const uuids: readonly unknown[] =
        'user_message_uuids' in message && Array.isArray(message.user_message_uuids)
          ? message.user_message_uuids
          : 'user_message_uuid' in message && typeof message.user_message_uuid === 'string'
            ? [message.user_message_uuid]
            : []
      for (const uuid of uuids) {
        if (typeof uuid !== 'string') continue
        const input = this.inputs.get(uuid)
        if (!input) continue
        boundaryInputUuids.push(uuid)
        if (input.steer && !input.boundary) {
          input.boundary = true
          steers.push(input.state.inputId)
        }
        if (message.type !== 'result') this.inputFacts(input, ['placed'])
        else {
          const local = 'local_command' in message && !!message.local_command
          const outcome =
            message.terminal_reason === 'aborted_streaming' || message.terminal_reason === 'aborted_tools'
              ? 'aborted'
              : message.is_error || message.subtype !== 'success'
                ? 'failed'
                : local || message.stop_reason === 'end_turn' || message.terminal_reason === 'completed'
                  ? 'completed'
                  : 'unanswered'
          this.inputFacts(input, local ? ['locally-handled'] : ['placed'], {
            outcome,
            error: outcome === 'failed' ? runtimeError('submit', 'native-result-error') : undefined
          })
        }
      }
    }
    projection.publish(
      events,
      { source: 'live', message },
      steers.length ? [{ type: 'input-boundary', inputIds: steers }] : [],
      compactedContext && message.type === 'system' && message.subtype === 'compact_boundary'
        ? await this.compactionSummary(message.session_id, message.uuid)
        : undefined,
      steers.length ? boundaryInputUuids : undefined
    )
  }

  async interrupt(projection: ClaudeProjection) {
    if (this.closing || this.lost || this.resetFrom || projection.thread.id !== this.activeSession)
      return rejected('interrupt', 'closed')
    const compaction = this.compaction
    if (compaction?.stage === 'checking' || compaction?.stage === 'queued') {
      compaction.finish(rejected('compact', 'cancelled'))
      return { status: 'confirmed' as const, value: undefined }
    }
    if (!this.sdk) return { status: 'confirmed' as const, value: undefined }
    try {
      const receipt = await this.sdk.interrupt()
      for (const uuid of receipt?.still_queued ?? []) {
        const input = this.inputs.get(uuid)
        if (input) this.inputFacts(input, ['accepted', 'queued'])
      }
      return { status: 'confirmed' as const, value: undefined }
    } catch (error) {
      this.report(error)
      return { status: 'unknown' as const, error: runtimeError('interrupt', 'native-error') }
    }
  }

  async stopTask(taskId: string) {
    if (this.closing || this.lost) return rejected('stopTask', 'closed')
    if (!this.tasks.has(taskId) || !this.sdk) return rejected('stopTask', 'unknown-task')
    try {
      await this.sdk.stopTask(taskId)
      return { status: 'confirmed' as const, value: undefined }
    } catch (error) {
      this.report(error)
      return { status: 'unknown' as const, error: runtimeError('stopTask', 'native-error') }
    }
  }

  async refresh(sessionId: string): Promise<boolean> {
    if (this.reading) {
      await this.reading
      return this.refresh(sessionId)
    }
    this.buffered = []
    this.reading = (async () => {
      const archive = await readArchive(this.runtime.configDir, this.config.cwd, sessionId)
      if (!archive) return false
      const root = this.projection(sessionId)
      const entriesFor = (agentId?: string): NativeArchiveEntry[] =>
        archive.entries
          .filter((batch) => batch.subpath === (agentId ? `subagents/agent-${agentId}` : undefined))
          .flatMap((batch) => batch.entries)
      this.archives.set(root.thread.id, root.restore(archive.messages, entriesFor()))
      for (const native of archive.children) {
        const child = this.projection(sessionId, native.agentId)
        const entries = entriesFor(native.agentId)
        this.archives.set(child.thread.id, child.restore(native.messages, entries))
      }
      for (const native of archive.children) {
        const entries = entriesFor(native.agentId)
        const parent = native.messages.find((message) => message.parent_agent_id)?.parent_agent_id
        const metadata = entries.find((entry) => Object.hasOwn(entry, 'parentAgentId'))
        const parentId =
          parent ??
          (metadata?.parentAgentId === null
            ? null
            : typeof metadata?.parentAgentId === 'string'
              ? metadata.parentAgentId
              : undefined)
        const task: Task = this.tasks.get(native.agentId) ?? { sessionId, agent: true, parentId }
        const toolCallId = native.messages.find((message) => message.parent_tool_use_id)?.parent_tool_use_id
        if (!task.origin && toolCallId) {
          const parentView = this.projection(sessionId, parentId ?? undefined)
          const call = parentView.spawnCall(toolCallId)
          if (call) {
            const description = (call.input as { description?: unknown })?.description
            task.origin = { toolCallId, ...(typeof description === 'string' && { description }) }
          }
        }
        this.tasks.set(native.agentId, task)
        this.relation(native.agentId, task)
      }
      return true
    })()
    try {
      return await this.reading
    } finally {
      this.reading = undefined
      const buffered = this.buffered
      this.buffered = undefined
      for (const message of buffered ?? []) await this.consume(message)
    }
  }

  async archive(projection: ClaudeProjection, refresh = true): Promise<OperationResult<ClaudeArchive>> {
    try {
      if (!refresh) return { status: 'confirmed', value: cloneHistoryData(projection.committed()) }
      if (!(await this.refresh(projection.thread.id.split('/')[0])))
        return rejected('archive', 'native-storage-missing')
      const archive = this.archives.get(projection.thread.id)
      return archive
        ? { status: 'confirmed', value: cloneHistoryData(archive) }
        : rejected('archive', 'native-storage-missing')
    } catch (error) {
      this.report(error)
      return rejected('archive', 'native-storage-missing')
    }
  }

  async settled(): Promise<void> {
    await this.compaction?.completion
    let observation: Observation | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        observation = this.projection(this.activeSession).feed.observe((batch) => {
          const closed = batch.events.find((event) => event.type === 'closed')
          if (closed) {
            if (closed.reason === 'shutdown') resolve()
            else reject(new Error('Claude native source closed before quiescence'))
            return
          }
          const state = this.projection(this.activeSession).control.snapshot
          if (
            !state.active &&
            !state.backgroundWorkActive &&
            !this.queue.length &&
            [...this.inputs.values()].every((input) => input.state.outcome)
          )
            resolve()
        })
      })
    } finally {
      await observation?.stop()
    }
  }

  async shutdown(): Promise<OperationResult<void>> {
    this.closing = true
    this.wake?.()
    this.failPending()
    await this.queryLease?.release()
    if (this.sdk) {
      let timeout: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        (async () => {
          await this.pump
          await this.exit
        })(),
        new Promise<void>((resolve) => {
          // The SDK escalates after 2s + 5s. Allow exit delivery and source drain afterward.
          timeout = setTimeout(resolve, 10_000)
        })
      ])
      clearTimeout(timeout)
      if (this.exit && !this.exited)
        return { status: 'unknown', error: runtimeError('shutdown', 'process-exit-unconfirmed') }
      if (!this.drained) return { status: 'unknown', error: runtimeError('shutdown', 'source-drain-unconfirmed') }
      for (const sessionId of new Set([...this.projections.keys()].map((id) => id.split('/')[0]))) {
        try {
          await this.refresh(sessionId)
        } catch (error) {
          this.report(error)
        }
      }
    }
    for (const projection of this.projections.values()) {
      await projection.close()
      projection.feed.close('shutdown')
    }
    return { status: 'confirmed', value: undefined }
  }
}
