import {
  RequestError,
  type InitializeResponse,
  type NewSessionRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type StopReason
} from '@agentclientprotocol/sdk'

import {
  canReuseProcessOnResume,
  compareMcpServerSets,
  createResourcePool,
  findRefusedRuntimeOption,
  type PlacementRequest,
  formatRuntimeCommand,
  runtimeId,
  type InputState,
  type Observation,
  type OperationResult,
  type SubmitResult,
  type Thread
} from '@cherrystudio/agent-runtime'

import {
  connectAcpClient,
  type AcpAgent,
  type AcpClient,
  type AcpClientOptions,
  type AcpForkSessionOptions,
  type AcpSession
} from './client'
import { AcpControlError, AcpSessionControls } from './configuration'
import type { AcpHarnessSession, AcpNativeTurn } from './harness'
import { Projection } from './projection'
import { deadline, failure, unavailable, untilAborted } from './result'
import { acpSetupUpdate, bindSessionEvents, type AcpSessionEvents } from './sessionEvents'
import type {
  AcpHostContext,
  AcpInputDraft,
  AcpPromptOutcome,
  AcpRuntime,
  AcpRuntimeOptions,
  AcpSessionConfiguration,
  AcpThreadHandle,
  AcpTransportLease
} from './types'

interface Prompt {
  input: InputState
  sequence: number
  readonly permissions: AbortController
  readonly done: Promise<OperationResult<void>>
  settle(result: OperationResult<void>): void
  readonly completed: PromiseWithResolvers<AcpPromptOutcome>
}
type Frame = SessionNotification | AcpNativeTurn
interface Setup {
  readonly mode: 'create' | 'load' | 'resume'
  frames: Frame[]
  bytes: number
  overflow: boolean
  nativeTurn?: string
}

interface Owner {
  readonly thread: Thread
  readonly projection?: Projection
  readonly controls: AcpSessionControls
  readonly inputs?: Set<string>
  readonly observations: Set<Observation>
  work: Promise<void>
  session?: AcpSession
  config?: NewSessionRequest
  harness?: AcpHarnessSession
  events?: ReturnType<typeof bindSessionEvents>
  active?: Prompt
  lost: boolean
  setup?: Setup
}

export interface AcpInternalRuntimeOptions extends AcpRuntimeOptions {
  /** Raw client callbacks routed by sessionId when the host manages its own session dispatch. */
  readonly clientCallbacks?: AcpClientOptions['callbacks']
}

type Configure = (handle: AcpThreadHandle) => Promise<void>

const stopOutcomes = {
  end_turn: 'completed',
  cancelled: 'aborted',
  max_tokens: 'unanswered',
  max_turn_requests: 'unanswered',
  refusal: 'unanswered'
} satisfies Record<StopReason, NonNullable<InputState['outcome']>>

/** Each pool shares only one backend configuration, including its callbacks and credentials. */
export function createAcpRuntimePool(options: AcpRuntimeOptions, placement: PlacementRequest = 'auto') {
  function start() {
    const { replay, drainPrompts } = buildAcpRuntime(options)
    const { shutdown, ...resource } = replay
    return {
      ownership: 'owned' as const,
      resource,
      async close() {
        await drainPrompts()
        const result = await shutdown()
        if (result.status !== 'confirmed') throw new Error(result.error.message)
      }
    }
  }
  return createResourcePool(placement, 'isolated', { isolated: start, shared: start })
}

export function createAcpRuntime(options: AcpRuntimeOptions): AcpRuntime {
  return buildAcpRuntime(options).replay
}

export function buildAcpRuntime(options: AcpInternalRuntimeOptions) {
  let lease: AcpTransportLease | undefined
  let connection: AcpClient | undefined
  let capabilities: InitializeResponse['agentCapabilities']
  let starting: Promise<AcpAgent> | undefined
  let state: 'running' | 'stopping' | 'stopped' = 'running'
  let shutdownAttempt: Promise<OperationResult<void>> | undefined
  let creating = Promise.resolve()
  let provisional: Setup | undefined
  let forkingInFlight = 0
  const transientForkSessions = new Set<string>()
  const stopping = new AbortController()
  const transport = new AbortController()
  function disconnect(reason?: Error) {
    transport.abort(reason)
    connection?.close(reason)
  }
  const harnessAdapter = options.harness
  const hasEventSink = options.events !== undefined
  const owners = new Map<string, Owner>()
  const childToParent = new Map<string, string>()
  const opening = new Map<string, Promise<{ owner: Owner; handle?: AcpThreadHandle }>>()

  function rootSessionId(sessionId: string): string {
    let current = sessionId
    const seen = new Set<string>()
    while (!owners.has(current)) {
      const parent = childToParent.get(current)
      if (!parent || seen.has(parent)) break
      seen.add(current)
      current = parent
    }
    return current
  }

  function findOwner(sessionId: string): Owner | undefined {
    return owners.get(rootSessionId(sessionId))
  }

  function clearChildren(parentSessionId: string): void {
    let removed = true
    const targets = new Set([parentSessionId])
    while (removed) {
      removed = false
      for (const [child, parent] of childToParent) {
        if (targets.has(parent) && !targets.has(child)) {
          targets.add(child)
          childToParent.delete(child)
          removed = true
        }
      }
    }
  }
  const callbacks = options.callbacks ?? {}
  const report = (error: unknown) => {
    try {
      options.report(error)
    } catch {
      /* Diagnostics cannot change execution. */
    }
  }

  function enqueue(owner: Owner, work: () => Promise<void> | void): Promise<void> {
    owner.work = owner.work.then(work).catch((error: unknown) => {
      report(error)
      lose(owner, 'projection-failed')
    })
    return owner.work
  }

  function lose(owner: Owner, code: string): void {
    if (owner.lost) return
    owner.lost = true
    clearChildren(owner.thread.id)
    owner.events?.close()
    owner.active?.permissions.abort()
    if (owner.active) {
      owner.projection?.publish({
        type: 'input.changed',
        input: { ...owner.active.input, error: failure('prompt', code, code) }
      })
      owner.active.settle(unavailable('prompt', code))
      owner.active.completed.reject(new Error('ACP connection closed'))
    }
    owner.projection?.publish({ type: 'gap', reason: 'disconnected' })
    owner.projection?.publish({ type: 'activity.changed', activity: { state: 'unknown' } })
  }

  function deliver(owner: Owner, frame: Frame, replayed = false) {
    if (owner.lost) return
    const eventSink = owner.events
    if (eventSink) {
      // Event-sink consumers take incremental facts synchronously in wire order.
      try {
        if ('update' in frame) eventSink.receive(frame.update, frame.sessionId, replayed)
        else eventSink.acceptNativeTurn(frame)
      } catch (error) {
        report(error)
        disconnect(error instanceof Error ? error : new Error('ACP update failed'))
      }
      return
    }
    if (!('update' in frame)) return
    void enqueue(owner, () => {
      if (owner.lost) return
      const { update } = frame
      if (frame.sessionId === owner.thread.id) {
        if (update.sessionUpdate === 'config_option_update') owner.controls.acceptOptions(update.configOptions)
        if (update.sessionUpdate === 'current_mode_update') owner.controls.acceptMode(update.currentModeId)
      }
      return owner.projection?.update(update, frame.sessionId)
    })
  }

  function route(frame: Frame) {
    if (transientForkSessions.has(frame.sessionId)) return
    if ('update' in frame && frame.update.sessionUpdate === 'subagent_update') {
      const childId = frame.update.sessionId
      if (childId && childId !== frame.sessionId && !owners.has(childId)) {
        childToParent.set(childId, frame.sessionId)
      }
    }
    const owner = findOwner(frame.sessionId)
    const setup = owner ? owner.setup : provisional
    if (!setup) {
      if (owner) deliver(owner, frame)
      else if (forkingInFlight === 0) report(new Error(`Update for unowned ACP session: ${frame.sessionId}`))
      return
    }
    if (hasEventSink) {
      if ('update' in frame) {
        const isChildFrame = owner ? frame.sessionId !== owner.thread.id : childToParent.has(frame.sessionId)
        const isSessionMessage =
          frame.update.sessionUpdate === 'session_message' || frame.update.sessionUpdate === 'session_message_chunk'
        const keepForLiveSetup = setup.mode !== 'load' && (isChildFrame || isSessionMessage)
        if (
          setup.nativeTurn !== frame.sessionId &&
          !keepForLiveSetup &&
          !acpSetupUpdate(frame.update, owner ? undefined : harnessAdapter)
        )
          return
      } else if (frame.state === 'started') setup.nativeTurn = frame.sessionId
      else if (setup.nativeTurn === frame.sessionId) setup.nativeTurn = undefined
    }
    setup.bytes += Buffer.byteLength(JSON.stringify(frame), 'utf8')
    if (setup.frames.length >= 256 || setup.bytes > 8 * 1024 * 1024) setup.overflow = true
    else if (!setup.overflow) setup.frames.push(frame)
  }

  async function permission(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const owner = findOwner(params.sessionId)
    const prompt = owner?.active
    const cancelled: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } }
    if (!owner || !prompt || !callbacks.permission || owner.lost || state !== 'running') return cancelled
    const lifetime = AbortSignal.any([signal, stopping.signal, prompt.permissions.signal])
    owner.events?.setPermissionPending(1)
    try {
      const answer = await untilAborted(
        () => callbacks.permission!(params, { thread: owner.thread, signal: lifetime }),
        lifetime
      )
      if (lifetime.aborted || owner.active !== prompt) return cancelled
      const outcome = answer.outcome
      if (outcome.outcome === 'selected' && !params.options.some((option) => option.optionId === outcome.optionId)) {
        report(new Error('Permission selection was not offered by the agent'))
        return cancelled
      }
      return answer
    } catch (error) {
      if (!lifetime.aborted) report(error)
      return cancelled
    } finally {
      owner.events?.setPermissionPending(-1)
    }
  }

  async function start(): Promise<AcpAgent> {
    if (state !== 'running') throw new Error('Runtime is shutting down')
    if (starting) return starting
    starting = (async () => {
      lease = await options.connect()
      if (state !== 'running') throw new Error('Runtime is shutting down')
      transport.signal.throwIfAborted()
      function host<P extends object, R>(handler: (params: P, context: AcpHostContext) => Promise<R>) {
        return (params: P, { signal }: { signal: AbortSignal }): Promise<R> => {
          const sessionId = 'sessionId' in params ? params.sessionId : undefined
          if (typeof sessionId !== 'string') throw RequestError.invalidParams(undefined, 'Callback requires a session')
          const owner = findOwner(sessionId)
          if (!owner || owner.lost) throw RequestError.sessionNotFound(sessionId)
          if (state !== 'running') throw RequestError.invalidParams(undefined, 'Runtime is shutting down')
          const lifetime = AbortSignal.any([signal, stopping.signal])
          return untilAborted(() => handler(params, { thread: owner.thread, signal: lifetime }), lifetime)
        }
      }
      const elicitation = callbacks.elicitation && host(callbacks.elicitation)
      const urlElicitation = callbacks.urlElicitation && host(callbacks.urlElicitation)
      const routedClientCallbacks = options.clientCallbacks && {
        ...options.clientCallbacks,
        permission:
          options.clientCallbacks.permission &&
          (async (params: RequestPermissionRequest, context: { signal: AbortSignal }) => {
            const owner = findOwner(params.sessionId)
            owner?.events?.setPermissionPending(1)
            try {
              return await options.clientCallbacks!.permission!(params, context)
            } finally {
              owner?.events?.setPermissionPending(-1)
            }
          })
      }
      connection = connectAcpClient(lease.stream, {
        clientInfo: options.clientInfo ?? { name: 'cherry-acp-v1', version: '0.0.0' },
        update: route,
        nativeTurn: route,
        backgroundTasks: (sessionId, tasks) => {
          const owner = findOwner(sessionId)
          if (owner && !owner.lost) owner.events?.acceptBackgroundTasks(tasks)
        },
        harness: harnessAdapter,
        denyMutation:
          options.denyMutation ??
          (harnessAdapter?.hostMutations === 'disabled'
            ? () => RequestError.invalidParams(undefined, 'Host writes and terminals are disabled')
            : undefined),
        authCapabilities: options.authCapabilities,
        sessionCapabilities: { configOptions: { boolean: {} }, notices: {}, compaction: {}, cursors: {} },
        planCapabilities: {},
        subagentCapabilities: {},
        callbacks: routedClientCallbacks ?? {
          permission: (params, { signal }) => permission(params, signal),
          readTextFile: callbacks.readTextFile && host(callbacks.readTextFile),
          writeTextFile: callbacks.writeTextFile && host(callbacks.writeTextFile),
          terminal: callbacks.terminal && {
            create: host(callbacks.terminal.create),
            output: host(callbacks.terminal.output),
            release: host(callbacks.terminal.release),
            waitForExit: host(callbacks.terminal.waitForExit),
            kill: host(callbacks.terminal.kill)
          },
          elicitation:
            elicitation &&
            ((params, context) => {
              if (params.mode !== 'form')
                throw RequestError.invalidParams(undefined, 'Only session-scoped form elicitation is supported')
              return elicitation(params, context)
            }),
          urlElicitation,
          elicitationComplete: callbacks.elicitationComplete
        }
      })
      connection.signal.addEventListener(
        'abort',
        () => {
          transport.abort(connection?.signal.reason)
          for (const owner of owners.values()) void enqueue(owner, () => lose(owner, 'source-lost'))
        },
        { once: true }
      )
      const agent = await connection.initialize()
      capabilities = agent.response.agentCapabilities
      return agent
    })()
    return starting
  }

  async function operation<T>(name: string, work: () => Promise<T>): Promise<OperationResult<T>> {
    if (state !== 'running') return unavailable(name, 'runtime-closed', 'rejected')
    try {
      return { status: 'confirmed', value: await work() }
    } catch (error) {
      return {
        status: connection?.signal.aborted ? 'unknown' : error instanceof AcpControlError ? error.status : 'rejected',
        error: failure(name, error instanceof AcpControlError ? error.code : 'request-failed', error)
      }
    }
  }

  function newOwner(sessionId: string): Owner {
    const thread = { backendId: options.backendId, id: runtimeId<'thread'>(sessionId) }
    const controls = new AcpSessionControls()
    const owner: Owner = {
      thread,
      controls,
      projection: hasEventSink ? undefined : new Projection(sessionId, thread, controls, report),
      inputs: hasEventSink ? undefined : new Set(),
      observations: new Set(),
      work: Promise.resolve(),
      lost: false
    }
    owners.set(sessionId, owner)
    return owner
  }

  function checkRefusedOptions(op: 'create' | 'open', config: NewSessionRequest): void {
    const refused = findRefusedRuntimeOption(options.capabilities, op, {
      cwd: config.cwd,
      mcpServers: config.mcpServers,
      additionalDirectories: config.additionalDirectories,
      systemPrompt: config.systemPrompt
    })
    if (refused) throw new AcpControlError('unsupported', refused.code, refused.message)
  }

  function validateConfiguration(config: NewSessionRequest): void {
    if (config.additionalDirectories?.length && !capabilities?.sessionCapabilities?.additionalDirectories)
      throw new Error('Agent does not support additional directories')
    if (config.systemPrompt != null) {
      const systemPrompt = capabilities?.sessionCapabilities?.systemPrompt
      if (!systemPrompt) throw new Error('Agent does not support system prompt')
      if (config.systemPrompt.mode === 'override' && !systemPrompt.mode?.override)
        throw new Error('Agent does not support override system prompt mode')
      if (config.systemPrompt.mode !== 'append' && config.systemPrompt.mode !== 'override')
        throw new Error(`Agent does not support system prompt mode: ${config.systemPrompt.mode}`)
      if (!config.systemPrompt.content.length) throw new Error('System prompt content cannot be empty')
    }
    for (const server of config.mcpServers) {
      if ('type' in server && server.type === 'http' && !capabilities?.mcpCapabilities?.http)
        throw new Error('Agent does not support HTTP MCP')
      if ('type' in server && server.type === 'sse' && !capabilities?.mcpCapabilities?.sse)
        throw new Error('Agent does not support SSE MCP')
    }
  }

  function attachPrompt(owner: Owner, prompt: Prompt, seq: number, draft: AcpInputDraft): void {
    const { session, projection } = owner
    if (!session) return
    const harness = owner.events?.harness ?? owner.harness
    const complete = (outcome: OperationResult<void>) => {
      owner.events?.finish()
      prompt.permissions.abort()
      owner.active = undefined
      prompt.settle(outcome)
    }
    harness?.resetTurnForkMeta?.()
    void session.prompt([...draft.content], harness?.promptMeta).then(
      async ({ response, usage }) => {
        await enqueue(owner, async () => {
          if (owner.lost) {
            prompt.completed.reject(new Error('ACP connection closed'))
            return
          }
          if (owner.active !== prompt || prompt.sequence !== seq) {
            projection?.rememberPrompt(draft.inputId, response)
            return
          }
          if (typeof response.stopReason !== 'string' || !Object.hasOwn(stopOutcomes, response.stopReason)) {
            const invalid = new Error('Invalid ACP stop reason')
            prompt.completed.reject(invalid)
            throw invalid
          }
          projection?.rememberPrompt(draft.inputId, response)
          await projection?.finish('complete')
          const outcome = stopOutcomes[response.stopReason]
          projection?.publish({ type: 'input.changed', input: { ...prompt.input, outcome } })
          projection?.publish({ type: 'activity.changed', activity: { state: 'idle' } })
          complete({ status: 'confirmed', value: undefined })
          prompt.completed.resolve({
            stopReason: response.stopReason,
            usage,
            context: harness?.contextAfterPrompt?.(response, draft.inputId)
          })
        })
      },
      async (error: unknown) => {
        await enqueue(owner, async () => {
          if (owner.lost || connection?.signal.aborted || !(error instanceof RequestError)) {
            if (owner.active === prompt && prompt.sequence === seq) prompt.completed.reject(error)
            lose(owner, 'source-lost')
            return
          }
          if (owner.active !== prompt || prompt.sequence !== seq) return
          await projection?.finish('unknown')
          projection?.publish({
            type: 'input.changed',
            input: { ...prompt.input, outcome: 'failed', error: failure('prompt', 'remote-error', error) }
          })
          projection?.publish({ type: 'activity.changed', activity: { state: 'unknown' } })
          complete({ status: 'rejected', error: failure('prompt', 'remote-error', error) })
          prompt.completed.reject(error)
        })
      }
    )
  }

  function dispatch(
    owner: Owner,
    input: AcpInputDraft
  ):
    | { receipt: Extract<SubmitResult, { status: 'acknowledged' }>; completed: Promise<AcpPromptOutcome> }
    | { receipt: Exclude<SubmitResult, { status: 'acknowledged' }> } {
    const reject = (code: string, status: 'rejected' | 'unsupported' = 'rejected') => ({
      receipt: { status, inputId: input.inputId, error: failure('submit', code, code) }
    })
    const { session, projection } = owner
    if (state !== 'running' || !session || !connection || owner.lost || connection.signal.aborted)
      return reject('source-unavailable')
    if (owner.inputs?.has(input.inputId)) return reject('duplicate-input')
    if (!owner.active && owner.events?.canYieldSyntheticNativeTurn) owner.events.finishSyntheticNativeTurn()
    if (owner.active || owner.controls.busy || owner.events?.busy) return reject('busy')
    const promptCapabilities = capabilities?.promptCapabilities
    if (
      input.content.some(
        (part) =>
          (part.type === 'image' && !promptCapabilities?.image) ||
          (part.type === 'audio' && !promptCapabilities?.audio) ||
          (part.type === 'resource' && !promptCapabilities?.embeddedContext)
      )
    )
      return reject('unsupported-prompt-content', 'unsupported')

    const result = Promise.withResolvers<OperationResult<void>>()
    const completed = Promise.withResolvers<AcpPromptOutcome>()
    const prompt: Prompt = {
      input: { inputId: input.inputId, facts: ['dispatch-started'] },
      sequence: 0,
      permissions: new AbortController(),
      done: result.promise,
      settle: result.resolve,
      completed
    }
    owner.active = prompt
    owner.inputs?.add(input.inputId)
    projection?.boundary()
    projection?.publish({ type: 'input.changed', input: prompt.input })
    projection?.publish({ type: 'activity.changed', activity: { state: 'active' } })
    attachPrompt(owner, prompt, 0, input)
    return {
      receipt: { status: 'acknowledged', inputId: input.inputId, facts: ['dispatch-started'] },
      completed: completed.promise
    }
  }

  function steerWithPrompt(owner: Owner, draft: AcpInputDraft): SubmitResult {
    const reject = (code: string, message: string, status: 'rejected' | 'unsupported' = 'rejected'): SubmitResult => ({
      status,
      inputId: draft.inputId,
      error: failure('steer', code, message)
    })
    if (state !== 'running' || !owner.session || !connection || owner.lost || connection.signal.aborted) {
      return reject('source-unavailable', 'ACP session is unavailable')
    }
    const prompt = owner.active
    if (!prompt) return reject('no-active-turn', 'ACP turn is not active')
    if (owner.inputs?.has(draft.inputId)) return reject('duplicate-input', 'Duplicate steer input ID')
    const promptCapabilities = capabilities?.promptCapabilities
    if (
      draft.content.some(
        (part) =>
          (part.type === 'image' && !promptCapabilities?.image) ||
          (part.type === 'audio' && !promptCapabilities?.audio) ||
          (part.type === 'resource' && !promptCapabilities?.embeddedContext)
      )
    ) {
      return reject('unsupported-prompt-content', 'Unsupported prompt content', 'unsupported')
    }

    const seq = ++prompt.sequence
    owner.inputs?.add(draft.inputId)
    prompt.input = { inputId: draft.inputId, facts: ['accepted', 'dispatch-started', 'placed'] }
    owner.projection?.publish({ type: 'input.changed', input: prompt.input })
    attachPrompt(owner, prompt, seq, draft)
    return { status: 'acknowledged', inputId: draft.inputId, facts: ['accepted', 'placed'] }
  }

  async function interrupt(owner: Owner): Promise<OperationResult<void>> {
    const prompt = owner.active
    const nativeWork = owner.events?.work
    const synthetic = !prompt && owner.events?.isSyntheticNativeTurn
    if (!prompt && !nativeWork)
      return owner.lost ? unavailable('interrupt', 'source-lost') : { status: 'confirmed', value: undefined }
    prompt?.permissions.abort()
    try {
      await deadline(owner.session!.cancel())
      if (prompt) return await deadline(prompt.done)
      if (synthetic) owner.events?.finishSyntheticNativeTurn({ cancelled: true })
      else if (nativeWork) await deadline(nativeWork)
      return owner.lost ? unavailable('interrupt', 'source-lost') : { status: 'confirmed', value: undefined }
    } catch (error) {
      return { status: 'unknown', error: failure('interrupt', 'unconfirmed-cancellation', error) }
    }
  }

  function access(owner: Owner) {
    const session = owner.session
    if (!session) throw new Error('ACP session setup is incomplete')
    let released = false
    const observations = new Set<Observation>()
    const available = () => !released && state === 'running' && !owner.lost
    const { controls, projection } = owner
    const commit = (change: () => boolean) =>
      enqueue(owner, () => {
        if (!owner.lost && change()) {
          projection?.publishConfiguration()
          owner.events?.publishOptions()
        }
      })
    async function runControl(name: string, work: () => Promise<void>): Promise<OperationResult<void>> {
      if (!available()) return unavailable(name, 'access-closed', 'rejected')
      if (!owner.active && owner.events?.canYieldSyntheticNativeTurn) owner.events.finishSyntheticNativeTurn()
      if (owner.active || owner.events?.busy) return unavailable(name, 'busy', 'rejected')
      try {
        return await operation(name, work)
      } finally {
        owner.events?.drainNativeTurn()
      }
    }
    function observe(create: () => Observation): Promise<OperationResult<Observation>> {
      if (!available()) return Promise.resolve(unavailable('observe', 'access-closed', 'rejected'))
      const raw = create()
      const observation: Observation = {
        drain: () => raw.drain(),
        stop: async () => {
          await raw.stop()
          observations.delete(observation)
          owner.observations.delete(observation)
        }
      }
      observations.add(observation)
      owner.observations.add(observation)
      return Promise.resolve({ status: 'confirmed', value: observation })
    }
    function startPrompt(input: AcpInputDraft) {
      return available()
        ? dispatch(owner, input)
        : {
            receipt: {
              status: 'rejected' as const,
              inputId: input.inputId,
              error: failure('submit', 'access-closed', 'Access is closed')
            }
          }
    }
    async function send(input: AcpInputDraft): Promise<SubmitResult> {
      const result = startPrompt(input)
      if ('completed' in result) void result.completed.catch(() => {})
      return result.receipt
    }
    const handle: Omit<AcpThreadHandle, 'acp'> = {
      thread: owner.thread,
      input: { submit: (input) => send({ ...input, content: [{ type: 'text', text: input.text }] }) },
      contextUsage: async () =>
        available()
          ? ((owner.events?.harness ?? owner.harness)?.inspectContextUsage?.() ??
            projection?.contextUsage() ??
            unavailable('contextUsage', 'missing-native-context-or-model', 'unsupported'))
          : unavailable('contextUsage', 'access-closed', 'rejected'),
      observe: (sink) =>
        projection
          ? observe(() => projection.feed.observe(sink))
          : Promise.resolve(unavailable('observe', 'session-events-mode', 'unsupported')),
      interrupt: () =>
        available() ? interrupt(owner) : Promise.resolve(unavailable('interrupt', 'access-closed', 'rejected')),
      release: async () => {
        released = true
        await Promise.all([...observations].map((observation) => observation.stop()))
      }
    }
    return {
      handle,
      observe,
      startPrompt,
      available,
      runControl,
      commit,
      acp: {
        submit: send,
        get model() {
          return controls.model
        },
        setMode: (modeId: string) => runControl('setMode', () => controls.setMode(session, modeId, commit)),
        setConfigOption: (configId: string, value: string | boolean) =>
          runControl('setConfigOption', () => controls.setOption(session, configId, value, commit)),
        selectModel: (modelId: string) =>
          runControl('selectModel', () => controls.selectModel(session, modelId, commit))
      }
    }
  }

  function createHandle(owner: Owner, ownsObserver = false): AcpThreadHandle {
    const { handle, acp, observe, startPrompt, available, runControl, commit } = access(owner)
    let detaching: Promise<void> | undefined
    const updates = owner.events
    const harness = updates?.harness ?? owner.harness
    const projection = owner.projection
    const compact = updates?.compact ?? harness?.compact
    const runPrompt = async (draft: AcpInputDraft): Promise<AcpPromptOutcome> => {
      const result = startPrompt(draft)
      if ('completed' in result) return result.completed
      throw new Error(result.receipt.error.message)
    }
    return {
      ...handle,
      compact: compact && (async () => (available() ? compact() : unavailable('compact', 'access-closed', 'rejected'))),
      async release() {
        if (ownsObserver && options.events === 'per-session') {
          detaching ??= (async () => {
            if (owners.get(owner.thread.id) !== owner) return
            if (!owner.lost && (owner.active || updates?.work)) {
              const result = await interrupt(owner)
              if (result.status !== 'confirmed') lose(owner, 'unconfirmed-cancellation')
            }
            await discard(owner)
          })()
          await detaching
        }
        if (ownsObserver) updates?.releaseObserver()
        await handle.release()
      },
      acp: {
        get model() {
          return acp.model
        },
        submit: acp.submit,
        selectModel: acp.selectModel,
        setMode: acp.setMode,
        setConfigOption: acp.setConfigOption,
        state: () =>
          projection
            ? projection.state()
            : {
                configuration: owner.controls.snapshot,
                turns: [],
                messages: [],
                tools: [],
                metadata: [],
                plans: [],
                subagents: [],
                sessionMessages: []
              },
        observe: (sink) =>
          projection
            ? observe(() =>
                projection.feed.observeCaptured(sink, (event, delivery) => {
                  const update = event.type === 'gap' || event.type === 'closed' ? undefined : projection.publishing
                  return {
                    value: {
                      revision: projection.revision,
                      event,
                      ...(update && { update }),
                      ...((delivery !== 'update' || event.type === 'input.changed' || event.type === 'snapshot') && {
                        state: projection.state()
                      })
                    },
                    retain: !!update
                  }
                })
              )
            : Promise.resolve(unavailable('observe', 'session-events-mode', 'unsupported')),
        legacyEffort: harness?.legacyEffort,
        predictPrompt: harness?.predictPrompt,
        steer:
          harness?.steer ??
          (harness?.steersWithPrompt
            ? {
                whenIdle: 'reject',
                submit: async (draft) =>
                  available()
                    ? steerWithPrompt(owner, draft)
                    : {
                        status: 'rejected',
                        inputId: draft.inputId,
                        error: failure('steer', 'access-closed', 'Access is closed')
                      }
              }
            : undefined),
        get awaitingNativeTurn() {
          return updates?.awaitingNativeTurn ?? false
        },
        drainNativeTurn() {
          updates?.drainNativeTurn()
        },
        runPrompt,
        executeCommand: (command) =>
          runPrompt({ inputId: command.inputId, content: [{ type: 'text', text: formatRuntimeCommand(command) }] }),
        selectInitialModel: (selection) =>
          runControl('selectInitialModel', () =>
            owner.controls.selectModel(owner.session!, selection.model, commit, selection)
          ),
        readForkCursor: () => owner.session?.readForkCursor(),
        readTurnForkMeta: () => harness?.readTurnForkMeta?.(),
        cancelSubagent: async (childSessionId: string) => {
          if (
            !available() ||
            !owner.session ||
            !childToParent.has(childSessionId) ||
            rootSessionId(childSessionId) !== owner.thread.id
          )
            return false
          if (harness?.cancelSubagent) return harness.cancelSubagent(childSessionId)
          await owner.session.cancelSession(childSessionId)
          return true
        }
      }
    }
  }

  async function bind(
    owner: Owner,
    { session, configuration }: { session: AcpSession; configuration: AcpSessionConfiguration },
    setup: Setup,
    config: NewSessionRequest,
    configure?: Configure,
    events?: AcpSessionEvents
  ) {
    owner.session = session
    owner.config = config
    if (setup.overflow) throw new Error('ACP setup update buffer overflow')
    connection?.signal.throwIfAborted()
    owner.setup = undefined
    owner.controls.initialize(configuration, session.legacyModels)
    owner.projection?.publishConfiguration()
    let handle: AcpThreadHandle | undefined
    if (hasEventSink) {
      const observer = events ?? options.events
      if (!observer || observer === 'per-session') throw new Error('Missing ACP session observer')
      owner.events = bindSessionEvents(session, owner.controls, observer, () => !!owner.active)
      handle = createHandle(owner, true)
      observer.opened(handle, { ...configuration, configOptions: owner.controls.extraOptions })
    } else if (harnessAdapter) {
      owner.harness?.close?.()
      owner.harness = session.bindHarness(() => owner.controls.model.activeModel?.id)
    }
    const replayed = setup.mode === 'load'
    for (const frame of setup.frames) {
      if (frame.sessionId === session.id || rootSessionId(frame.sessionId) === session.id)
        deliver(owner, frame, replayed)
      else report(new Error(`Setup update belongs to a different session: ${frame.sessionId}`))
    }
    setup.frames.length = 0
    if (replayed && owner.projection) {
      void enqueue(owner, () => {
        owner.projection?.clearHistoricalSubagentState()
      })
    }
    await owner.work
    if (owner.lost) throw new Error('ACP connection closed')
    if (configure) await configure(handle ?? createHandle(owner))
    connection?.signal.throwIfAborted()
    owner.events?.ready()
    return handle
  }

  function create(config: NewSessionRequest, configure?: Configure, events?: AcpSessionEvents) {
    const work = creating.then(async () => {
      checkRefusedOptions('create', config)
      const agent = await start()
      validateConfiguration(config)
      const setup: Setup = { mode: 'create', frames: [], bytes: 0, overflow: false }
      provisional = setup
      try {
        const opened = await agent.create(config)
        if (owners.has(opened.session.id) || (events && opening.has(opened.session.id)))
          throw new Error('Agent returned an already owned session')
        const owner = newOwner(opened.session.id)
        try {
          return { owner, handle: await bind(owner, opened, setup, config, configure, events) }
        } catch (error) {
          await discard(owner)
          throw error
        }
      } finally {
        provisional = undefined
      }
    })
    creating = work.then(
      () => {},
      () => {}
    )
    return work
  }

  async function discard(owner: Owner) {
    if (options.events !== 'per-session') owners.delete(owner.thread.id)
    clearChildren(owner.thread.id)
    owner.lost = true
    owner.harness?.close?.()
    owner.events?.close()
    await owner.work
    await owner.projection?.close()
    if (owner.session?.close && !connection?.signal.aborted) {
      await deadline(owner.session.close()).catch(report)
    }
    if (owners.get(owner.thread.id) === owner) owners.delete(owner.thread.id)
  }

  function restoreMethod(agent: AcpAgent) {
    return harnessAdapter?.preferredRestore === 'load'
      ? agent.load
        ? { mode: 'load' as const, restore: agent.load }
        : agent.resume
          ? { mode: 'resume' as const, restore: agent.resume }
          : undefined
      : agent.resume
        ? { mode: 'resume' as const, restore: agent.resume }
        : agent.load
          ? { mode: 'load' as const, restore: agent.load }
          : undefined
  }

  async function open(thread: Thread, config?: NewSessionRequest, configure?: Configure, events?: AcpSessionEvents) {
    if (thread.backendId !== options.backendId)
      throw new AcpControlError('rejected', 'backend-mismatch', 'Invalid backend')
    if (state !== 'running') throw new AcpControlError('rejected', 'runtime-closed', 'Runtime is shutting down')
    if (config) checkRefusedOptions('open', config)
    if (events && (opening.has(thread.id) || owners.has(thread.id))) throw new Error('ACP session already bound')
    let pending = opening.get(thread.id)
    if (!pending) {
      const live = owners.get(thread.id)
      if (live) {
        if (!config || !live.config) {
          return { owner: live, handle: live.events ? createHandle(live) : undefined }
        }
        if (config.cwd !== live.config.cwd) {
          throw new AcpControlError(
            'rejected',
            'fresh-process-required',
            'Live ACP session working directory differs; open in a fresh process'
          )
        }
        const mcpDiff = compareMcpServerSets(live.config.mcpServers, config.mcpServers)
        if (!mcpDiff.changed) {
          return { owner: live, handle: live.events ? createHandle(live) : undefined }
        }
        if (!canReuseProcessOnResume(options.capabilities, live.config.mcpServers, config.mcpServers)) {
          throw new AcpControlError(
            'rejected',
            'fresh-process-required',
            'Live ACP session cannot safely apply MCP server changes in-process; open a fresh process'
          )
        }
        pending = (async () => {
          const agent = await start()
          const selected = restoreMethod(agent)
          if (!selected) {
            throw new AcpControlError(
              'rejected',
              'fresh-process-required',
              'ACP session restoration is unavailable for live configuration update'
            )
          }
          validateConfiguration(config)
          const setup: Setup = { mode: selected.mode, frames: [], bytes: 0, overflow: false }
          live.setup = setup
          live.projection?.publish({ type: 'gap', reason: 'mapping-reset' })
          const handle = await bind(
            live,
            await selected.restore({ ...config, sessionId: thread.id }),
            setup,
            config,
            configure,
            events
          )
          await live.projection?.finish('complete')
          return { owner: live, handle }
        })()
        opening.set(thread.id, pending)
      } else {
        pending = (async () => {
          const params = config ?? (await options.loadConfiguration?.(thread))
          if (!params)
            throw new AcpControlError(
              'unsupported',
              'native-load-unavailable',
              'ACP session restoration is unavailable'
            )
          checkRefusedOptions('open', params)
          const agent = await start()
          const selected = restoreMethod(agent)
          if (!selected)
            throw new AcpControlError(
              'unsupported',
              'native-load-unavailable',
              'ACP session restoration is unavailable'
            )
          if (state !== 'running') throw new Error('Runtime is shutting down')
          validateConfiguration(params)
          clearChildren(thread.id)
          const owner = newOwner(thread.id)
          const setup: Setup = { mode: selected.mode, frames: [], bytes: 0, overflow: false }
          owner.setup = setup
          owner.projection?.publish({ type: 'gap', reason: 'mapping-reset' })
          try {
            const handle = await bind(
              owner,
              await selected.restore({ ...params, sessionId: thread.id }),
              setup,
              params,
              configure,
              events
            )
            await owner.projection?.finish('complete')
            return { owner, handle }
          } catch (error) {
            await discard(owner)
            throw error
          }
        })()
        opening.set(thread.id, pending)
      }
    }
    try {
      return await pending
    } finally {
      if (opening.get(thread.id) === pending) opening.delete(thread.id)
    }
  }

  const replay: AcpRuntime = {
    capabilities: options.capabilities,
    // oxlint-disable-next-line no-restricted-globals -- Detach handshake metadata from the protocol connection.
    initialize: () => operation('initialize', async () => structuredClone((await start()).response)),
    authenticate: async (methodId) => {
      const ready = await operation('authenticate', start)
      if (ready.status !== 'confirmed') return ready
      if (!ready.value.response.authMethods?.some((method) => method.id === methodId))
        return unavailable('authenticate', 'unsupported-authentication', 'unsupported')
      return operation('authenticate', async () => {
        await ready.value.authenticate(methodId)
      })
    },
    logout: async () => {
      const ready = await operation('logout', start)
      if (ready.status !== 'confirmed') return ready
      if (!ready.value.logout) return unavailable('logout', 'unsupported-logout', 'unsupported')
      return operation('logout', ready.value.logout)
    },
    create: (config, callOptions) =>
      operation('create', async () => {
        const result = await create(config, callOptions?.configure, callOptions?.events)
        return result.handle ?? createHandle(result.owner)
      }),
    open: (thread, config, callOptions) =>
      operation('open', async () => {
        const result = await open(thread, config, callOptions?.configure, callOptions?.events)
        return result.handle ?? createHandle(result.owner)
      }),
    shutdown: () => {
      if (state === 'stopped') return Promise.resolve({ status: 'confirmed', value: undefined })
      if (shutdownAttempt) return shutdownAttempt
      state = 'stopping'
      stopping.abort()
      shutdownAttempt = (async (): Promise<OperationResult<void>> => {
        try {
          if (starting && !lease) await deadline(starting.catch(report))
          if (connection && !connection.signal.aborted) {
            await deadline(
              Promise.all(
                [...owners.values()].map(async (owner) => {
                  owner.active?.permissions.abort()
                  if (!owner.session) await opening.get(owner.thread.id)?.catch(report)
                  if (owner.active || owner.events?.work) await interrupt(owner)
                  await owner.session?.close?.()
                })
              )
            ).catch(report)
            disconnect()
          }
          childToParent.clear()
          if (lease) await deadline(lease.closeAndJoin())
          if (starting) await deadline(starting.catch(report))
          await deadline(Promise.allSettled([creating, ...opening.values()]))
          for (const owner of owners.values()) {
            await owner.work
            owner.harness?.close?.()
            await owner.projection?.close()
            owner.projection?.feed.close('shutdown')
          }
          await deadline(
            Promise.all(
              [...owners.values()].flatMap((owner) => [...owner.observations].map((observation) => observation.drain()))
            )
          )
          state = 'stopped'
          return { status: 'confirmed', value: undefined }
        } catch (error) {
          return { status: 'unknown', error: failure('shutdown', 'unconfirmed-termination', error) }
        } finally {
          shutdownAttempt = undefined
        }
      })()
      return shutdownAttempt
    }
  }
  return {
    replay,
    async drainPrompts() {
      await Promise.all([...owners.values()].flatMap((owner) => (owner.active ? [owner.active.done] : [])))
    },
    signal: transport.signal,
    disconnect,
    async initializeSession(events?: AcpSessionEvents) {
      if ((options.events === 'per-session') !== !!events) throw new Error('Invalid ACP observer scope')
      const agent = await start()
      return {
        response: agent.response,
        forkCapabilities: agent.forkCapabilities,
        fork: agent.fork
          ? async (cwd: string, sessionId: string, forkOptions?: AcpForkSessionOptions, signal?: AbortSignal) => {
              forkingInFlight++
              let forkedId: string | undefined
              try {
                const { session, configuration } = await agent.fork!(
                  {
                    sessionId,
                    cwd,
                    mcpServers: [],
                    ...(forkOptions?.additionalDirectories?.length && {
                      additionalDirectories: forkOptions.additionalDirectories
                    }),
                    ...(forkOptions?.systemPrompt && { systemPrompt: forkOptions.systemPrompt }),
                    ...(forkOptions?.cursorId ? { cursorId: forkOptions.cursorId } : {}),
                    ...(forkOptions?.meta ? { _meta: forkOptions.meta } : {})
                  },
                  signal
                )
                forkedId = session.id
                transientForkSessions.add(forkedId)
                await session.close?.().catch(() => {})
                return { sessionId: forkedId, configuration }
              } finally {
                forkingInFlight--
                if (forkedId) {
                  const id = forkedId
                  setTimeout(() => transientForkSessions.delete(id), 1000).unref?.()
                }
              }
            }
          : undefined,
        create: async (config: NewSessionRequest, configure: Configure) =>
          (await create(config, configure, events)).handle!,
        restore: restoreMethod(agent)
          ? async ({ sessionId, ...config }: NewSessionRequest & { sessionId: string }, configure: Configure) =>
              (await open({ backendId: options.backendId, id: runtimeId(sessionId) }, config, configure, events))
                .handle!
          : undefined
      }
    }
  }
}
