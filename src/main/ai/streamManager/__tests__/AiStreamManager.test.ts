import { EventEmitter } from 'node:events'

import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError, readUIMessageStream, type UIMessageChunk } from 'ai'
import Database from 'better-sqlite3'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AiService } from '@main/ai/AiService'
import type { AgentControlChunk } from '@main/ai/runtime/types'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { Emitter } from '@main/core/lifecycle/event'
import { diagnose } from '@main/services/diagnostics/scan/engine'
import {
  applyMessageProjectionUpdate,
  type MessageProjectionUpdate,
  type MessageProjectionView
} from '@shared/ai/messageProjection'
import { aiStreamAdmissionReasons, type StreamChunkPayload } from '@shared/ai/transport'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { UniqueModelId } from '@shared/data/types/model'
import type { SerializedError } from '@shared/types/error'

import type { ApprovalRequestedEvent } from '../../types'
import type { AiStreamRequest } from '../../types/requests'
import { AiStreamAdmissionError } from '../admission'
import type * as DispatchModule from '../context/dispatch'
import type { PersistAssistantInput } from '../persistence/PersistenceBackend'
import type {
  AgentPartChange,
  AgentMessageStreamSource,
  AiStreamSource,
  ExecutionPart,
  MessageStreamEvent
} from '../types'
import type {
  AiStreamManagerConfig,
  CherryUIMessage,
  ConversationCompletedEvent,
  ConversationUnsuccessfulEvent,
  StreamDoneResult,
  StreamErrorResult,
  StreamExecution,
  StreamListener,
  StreamPausedResult
} from '../types'

// ── Fake listener ───────────────────────────────────────────────────

class FakeListener implements StreamListener {
  readonly id: string
  readonly terminalPhase?: 'persistence' | 'cleanup'
  chunks: UIMessageChunk[] = []
  /** Second argument of each onChunk call, indexed by chunk position. */
  chunkSources: Array<string | undefined> = []
  doneResults: StreamDoneResult[] = []
  pausedResults: StreamPausedResult[] = []
  errorResults: StreamErrorResult[] = []
  alive = true
  onDoneImpl?: (result: StreamDoneResult) => void | Promise<void>
  onPausedImpl?: (result: StreamPausedResult) => void | Promise<void>
  onErrorImpl?: (result: StreamErrorResult) => void | Promise<void>
  onApprovalResolved?: (approvalId: string, toolCallId: string, approved: boolean) => void

  constructor(id: string, terminalPhase?: 'persistence' | 'cleanup') {
    this.id = id
    this.terminalPhase = terminalPhase
  }

  onChunk(chunk: UIMessageChunk, sourceModelId?: string): void {
    this.chunks.push(chunk)
    this.chunkSources.push(sourceModelId)
  }

  onDone(result: StreamDoneResult): void | Promise<void> {
    this.doneResults.push(result)
    return this.onDoneImpl?.(result)
  }

  onPaused(result: StreamPausedResult): void | Promise<void> {
    this.pausedResults.push(result)
    return this.onPausedImpl?.(result)
  }

  onError(result: StreamErrorResult): void | Promise<void> {
    this.errorResults.push(result)
    return this.onErrorImpl?.(result)
  }

  isAlive(): boolean {
    return this.alive
  }
}

// ── Mocks ───────────────────────────────────────────────────────────

const mockAbortPendingTurn = vi.fn<(sessionId: string, reason: string) => boolean>(() => false)
const mockGetMessageById = vi.hoisted(() => vi.fn())

// Real by default (steer continuations reach it through `dispatch()`); a test swaps it to observe admission.
const mockDispatchStreamRequest = vi.hoisted(() => vi.fn())
vi.mock('../context/dispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof DispatchModule>()
  mockDispatchStreamRequest.mockImplementation(actual.dispatchStreamRequest)
  return { ...actual, dispatchStreamRequest: mockDispatchStreamRequest }
})

vi.mock('@main/data/services/MessageService', () => ({
  messageService: {
    create: vi.fn().mockResolvedValue({ id: 'msg-001' }),
    getById: mockGetMessageById
  }
}))

// Default mock: never-closing stream so the execution loop parks in `reader.read()`
// and tests can drive terminal state (onExecutionDone / onExecutionError /
// abort + onExecutionPaused) explicitly.
function pendingStream(signal?: AbortSignal): ReadableStream<UIMessageChunk> {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      // Real provider streams close when their upstream `AbortSignal` fires.
      // Tee'd downstream readers stall otherwise — the accumulator branch
      // keeps reading and `await accumulator` hangs in tests.
      if (signal) {
        if (signal.aborted) controller.close()
        else signal.addEventListener('abort', () => controller.close(), { once: true })
      }
    }
  })
}

/** A stream whose feed is driven from the test body (enqueue / close). */
function controlledMessageSource() {
  const content = new Emitter<AgentPartChange>()
  const reconciled = new Emitter<readonly ExecutionPart[]>()
  let entries: readonly ExecutionPart[] = []
  let controller!: ReadableStreamDefaultController<MessageStreamEvent>
  const source: AgentMessageStreamSource = {
    kind: 'messages',
    onPart: content.event,
    onMessageReconciled: reconciled.event,
    readParts: () => entries,
    stream: new ReadableStream({ start: (value) => (controller = value) })
  }
  return {
    source,
    enqueue(
      event: AgentPartChange | { type: 'message'; entries: readonly ExecutionPart[] } | MessageStreamEvent,
      accepted?: readonly ExecutionPart[]
    ) {
      if (event.type === 'message') entries = event.entries
      else if (accepted) entries = accepted
      if (event.type === 'control' || event.type === 'error') controller.enqueue(event)
      else if (event.type === 'message') reconciled.fire(event.entries)
      else content.fire(event)
    },
    close: () => controller.close()
  }
}

function controlledStream(): {
  stream: ReadableStream<UIMessageChunk>
  enqueue: (chunk: UIMessageChunk) => void
  close: () => void
  error: (reason: unknown) => void
} {
  let controller!: ReadableStreamDefaultController<UIMessageChunk>
  const stream = new ReadableStream<UIMessageChunk>({
    start(c) {
      controller = c
    }
  })
  return {
    stream,
    enqueue: (chunk) => controller.enqueue(chunk),
    close: () => controller.close(),
    error: (reason) => controller.error(reason)
  }
}

const mockStreamText = vi.fn<
  (request: Parameters<AiService['streamText']>[0]) => Promise<ReadableStream<UIMessageChunk> | AiStreamSource>
>(async () => pendingStream())

/**
 * In-memory stand-in for Main's `CacheService`. `AiStreamManager` writes
 * topic status transitions via `setShared('topic.stream.statuses.${topicId}', …)`
 * (per-topic template key); tests observe the sequence of writes against
 * this fake and assert each per-topic value.
 */
const sharedCacheStore = new Map<string, unknown>()
const fakeCacheService = {
  getShared: vi.fn((key: string) => sharedCacheStore.get(key)),
  setShared: vi.fn((key: string, value: unknown) => {
    sharedCacheStore.set(key, value)
  })
}
const mockSaveSpans = vi.fn<(topicId: string) => Promise<void>>(async () => undefined)
const mockWillContinueTopic = vi.fn<(topicId: string) => boolean>(() => false)
const mockStopSession = vi.fn<(sessionId: string, reason: unknown) => Promise<void>>(async () => undefined)

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  // `AiService` is not in the shared `ServiceOverrides` union (which only
  // enumerates the minimal set of mocked core services). Cast to widen —
  // AiStreamManager reaches for `application.get('AiService')` at runtime,
  // and the mock factory's lookup is keyed by string so the extra entry
  // is wired up regardless of the type.
  return mockApplicationFactory({
    AiService: {
      streamText: async (request: Parameters<AiService['streamText']>[0]) => {
        const source = await mockStreamText(request)
        return source instanceof ReadableStream ? { kind: 'chunks', stream: source } : source
      }
    },
    CacheService: fakeCacheService,
    TraceStorageService: { saveSpans: mockSaveSpans },
    AgentSessionRuntimeService: {
      willContinueTopic: mockWillContinueTopic,
      abortPendingTurn: mockAbortPendingTurn,
      stopSession: mockStopSession
    }
  } as Parameters<typeof mockApplicationFactory>[0])
})

// ── Import after mocks ──────────────────────────────────────────────

const { AiStreamManager } = await import('../AiStreamManager')
const pipeStreamLoopModule = await import('../pipeStreamLoop')
const { StartupDeadline } = await import('../StartupDeadline')
const { PersistenceListener, TerminalPersistenceError } = await import('../listeners/PersistenceListener')
const { TraceFlushListener } = await import('../listeners/TraceFlushListener')
const { WebContentsListener } = await import('../listeners/WebContentsListener')
const { parseErrorLogLine } = await import('@main/services/diagnostics/scan/logFileSource')

// ── Helpers ─────────────────────────────────────────────────────────

type ManagerInstance = InstanceType<typeof AiStreamManager>

function createManager(config?: Partial<AiStreamManagerConfig>): ManagerInstance {
  BaseService.resetInstances()
  // Cast through unknown to bypass the lifecycle-decorated no-arg signature
  // in tests — the runtime constructor accepts `Partial<AiStreamManagerConfig>`.
  const Ctor = AiStreamManager as unknown as new (config?: Partial<AiStreamManagerConfig>) => ManagerInstance
  return new Ctor(config)
}

/**
 * Fake *only* the timers the idle watchdog uses.
 *
 * `IdleTimeoutController` is a bare `setTimeout`, so this hands the watchdog to
 * `vi.advanceTimersByTimeAsync` while leaving microtasks / `setImmediate` real —
 * which is what `readUIMessageStream`'s accumulator needs (a blanket
 * `useFakeTimers()` starves it). Lets the idle-timeout tests assert ordering
 * instead of betting on wall-clock margins (#17703).
 */
function useWatchdogTimers(): void {
  vi.useRealTimers()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
}

/**
 * Spin the real microtask/macrotask queue until `predicate` holds, without
 * touching the (faked) clock. Throws rather than hanging if it never does.
 */
async function flushUntil(predicate: () => boolean, maxTicks = 1000): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error(`flushUntil: predicate never became true within ${maxTicks} ticks`)
}

/**
 * Microtask-only variant of `flushUntil`, for suites on blanket fake timers where
 * `setImmediate` never fires. Advances no clock, so a test's own timer control is
 * left untouched.
 */
async function flushMicrotasksUntil(predicate: () => boolean, maxTicks = 100): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return
    await Promise.resolve()
  }
  throw new Error(`flushMicrotasksUntil: predicate never became true within ${maxTicks} microtasks`)
}

function chunk(text: string): UIMessageChunk {
  return { type: 'text-delta', delta: text, id: 'p1' } as unknown as UIMessageChunk
}

function error(msg: string): SerializedError {
  return { name: 'Error', message: msg, stack: null }
}

function req(topicId: string): AiStreamRequest {
  return { conversation: { id: topicId, topicId }, trigger: 'submit-message', messages: [] }
}

/**
 * Single-model convenience wrapper around `manager.send`.
 * Returns the resulting snapshot so tests can assert on observable state
 * without poking the manager's private map.
 */
function startSingle(
  manager: ManagerInstance,
  opts: {
    topicId: string
    modelId: `${string}::${string}`
    request: AiStreamRequest
    listeners: StreamListener[]
    siblingsGroupId?: number
    abortController?: AbortController
    isPersistentConversation?: boolean
  }
) {
  manager.send({
    topicId: opts.topicId,
    models: [{ modelId: opts.modelId, request: opts.request, abortController: opts.abortController }],
    listeners: opts.listeners,
    siblingsGroupId: opts.siblingsGroupId,
    isPersistentConversation: opts.isPersistentConversation
  })
  const snapshot = manager.inspect(opts.topicId)
  if (!snapshot) throw new Error(`inspect() returned undefined for topicId=${opts.topicId}`)
  return snapshot
}

// ── Tests ───────────────────────────────────────────────────────────

describe('AiStreamManager', () => {
  let mgr: ReturnType<typeof createManager>
  let approvalRequestedEvents: ApprovalRequestedEvent[]
  let conversationCompletedEvents: ConversationCompletedEvent[]

  beforeEach(() => {
    vi.useFakeTimers()
    mgr = createManager()
    approvalRequestedEvents = []
    conversationCompletedEvents = []
    mgr.onApprovalRequested((event) => approvalRequestedEvents.push(event))
    mgr.onConversationCompleted((event) => conversationCompletedEvents.push(event))
    vi.clearAllMocks()
    mockStreamText.mockImplementation(async (request: AiStreamRequest) =>
      pendingStream((request.requestOptions as { signal?: AbortSignal } | undefined)?.signal)
    )
    mockSaveSpans.mockResolvedValue(undefined)
    mockWillContinueTopic.mockReturnValue(false)
    mockAbortPendingTurn.mockReturnValue(false)
    mockGetMessageById.mockReset()
    sharedCacheStore.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps the exchange that requested approval when the resumed turn fails before a provider call', async () => {
    const { createHttpTraceFetch, resolveHttpTraceAttempt, readFailedHttpTrace } =
      await import('@main/ai/observability')
    const topicId = 'approval-trace'
    const messageId = 'same-reply'
    const modelId = 'provider::model'
    const request = { ...req(topicId), messageId }
    const before = new FakeListener('before-approval')
    const after = new FakeListener('after-approval')
    const feed = controlledStream()
    mockStreamText.mockImplementationOnce(async () => {
      const attempt = resolveHttpTraceAttempt(topicId, messageId)
      const fetch = createHttpTraceFetch(async () => new Response('approval tool call'), { topicId, attempt })
      await (await fetch('https://provider.test/chat', { method: 'POST', body: 'before approval' })).text()
      return feed.stream
    })
    mockStreamText.mockRejectedValueOnce(new Error('failed before calling provider'))

    startSingle(mgr, { topicId, modelId, request, listeners: [before], isPersistentConversation: true })
    mgr.onChunk(topicId, modelId, { type: 'tool-approval-request', toolCallId: 'write', approvalId: 'confirm' })
    feed.close()
    await vi.waitFor(() => expect(mgr.inspect(topicId)?.status).toBe('awaiting-approval'))
    await vi.waitFor(() => expect(before.doneResults).toHaveLength(1))

    mgr.send({
      topicId,
      models: [{ modelId, request }],
      listeners: [after],
      isPersistentConversation: true,
      resumeApproval: true
    })
    await vi.waitFor(() => expect(after.errorResults).toHaveLength(1))
    const id = after.errorResults[0].error.traceAttemptId
    assert(typeof id === 'string')
    expect(readFailedHttpTrace(topicId, messageId, id)?.spans[0]).toMatchObject({
      request: { body: 'before approval' },
      response: { body: 'approval tool call' }
    })
  })

  // The projection terminal must follow the archive barrier and contain the SDK's final accumulated text.
  it.each([false, true])('publishes SDK snapshots and respects persistence failure=%s', async (failWrite) => {
    const feed = controlledStream()
    mockStreamText.mockResolvedValueOnce(feed.stream)
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as Electron.WebContents
    let view: MessageProjectionView | null = null
    view = await mgr.attachProjection(sender, 'projection-topic', 'subscription', (update) => {
      if (view && update.type !== 'parts') view = applyMessageProjectionUpdate(view, update)!
    })
    let release!: () => void
    let entered = false
    const persistence = new PersistenceListener({
      topicId: 'projection-topic',
      modelId: 'p::m',
      backend: {
        kind: 'sqlite',
        persistAssistant: async () => {
          entered = true
          await new Promise<void>((resolve) => {
            release = resolve
          })
          if (failWrite) throw new Error('archive write failed')
          return { messageId: 'committed-row' }
        }
      },
      onPersistFailed: (error) => mgr.broadcastTopicError('projection-topic', 'p::m', error)
    })
    startSingle(mgr, {
      topicId: 'projection-topic',
      modelId: 'p::m',
      request: req('projection-topic'),
      listeners: [persistence]
    })
    feed.enqueue({ type: 'start', messageId: 'answer' })
    feed.enqueue({ type: 'text-start', id: 'text' })
    feed.enqueue({ type: 'text-delta', id: 'text', delta: 'visible before completion' })
    await vi.waitFor(() => expect(view?.messages[0]?.parts[0]).toMatchObject({ text: 'visible before completion' }))
    feed.enqueue({ type: 'text-end', id: 'text' })
    feed.enqueue({ type: 'finish' })
    feed.close()
    await vi.waitFor(() => expect(entered).toBe(true))
    expect(view).toMatchObject({ kind: 'topic', executions: [{ status: 'active' }] })
    release()
    await vi.waitFor(() =>
      expect(view).toMatchObject({ kind: 'topic', executions: [{ status: failWrite ? 'unresolved' : 'done' }] })
    )
    expect(view?.messages[0].parts[0]).toMatchObject({ text: 'visible before completion' })
    if (view?.kind !== 'topic') throw new Error('Topic projection required')
    expect(view.executions[0].savedMessageId).toBe(failWrite ? undefined : 'committed-row')
    if (failWrite) expect(view.messages[0].parts.at(-1)).toMatchObject({ type: 'data-error' })
    mgr.detachProjection(sender, 'subscription')
    sender.emit('destroyed')
  })

  it('keeps the Agent body and reports the same save failure to the current and reattaching window', async () => {
    const topicId = 'agent-session:failed-archive'
    const source = controlledMessageSource()
    mockStreamText.mockResolvedValueOnce(source.source)
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as Electron.WebContents
    let view: MessageProjectionView | null = null
    view = await mgr.attachProjection(sender, topicId, 'watch', (update) => {
      if (view && update.type !== 'parts') view = applyMessageProjectionUpdate(view, update)!
    })
    const persistence = new PersistenceListener({
      topicId,
      modelId: 'p::m',
      backend: {
        kind: 'agents-db',
        persistAssistant: async () => {
          throw new Error('archive unavailable')
        }
      },
      onPersistFailed: (error) => mgr.broadcastTopicError(topicId, 'p::m', error)
    })
    startSingle(mgr, { topicId, modelId: 'p::m', request: req(topicId), listeners: [persistence] })
    source.enqueue({
      type: 'message',
      entries: [{ partId: 'visible', pos: 1, payload: { type: 'text', text: 'Accepted body' } }]
    })
    await vi.waitFor(() => expect(view?.messages[0]?.parts[0]).toMatchObject({ text: 'Accepted body' }))
    source.close()
    await vi.waitFor(() => expect(view).toMatchObject({ executions: [{ status: 'unresolved' }] }))
    const reattached = await mgr.attachProjection(sender, topicId, 'second-window', () => {})
    assert.isNotNull(reattached)
    expect(view?.messages[0]?.parts).toMatchObject([
      { type: 'text', text: 'Accepted body' },
      { type: 'data-error', data: { message: 'archive unavailable' } }
    ])
    expect(reattached.messages[0]?.parts).toEqual(view?.messages[0]?.parts)
    expect(reattached.messages[0]?.partIds).toEqual(view?.messages[0]?.partIds)
    expect(reattached.messages[0]?.partIds?.[0]).toBe('visible')
    sender.emit('destroyed')
  })

  it.each([false, true])('preserves approval=%s when the runtime later reports a tool error', async (approved) => {
    const feed = controlledStream()
    mockStreamText.mockResolvedValueOnce(feed.stream)
    const listener = new FakeListener('denial-result')
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as Electron.WebContents
    let view: MessageProjectionView | null = null
    view = await mgr.attachProjection(sender, 'denied-projection', 'subscription', (update) => {
      if (view && update.type !== 'parts') view = applyMessageProjectionUpdate(view, update)!
    })
    startSingle(mgr, {
      topicId: 'denied-projection',
      modelId: 'p::m',
      request: req('denied-projection'),
      listeners: [listener]
    })
    feed.enqueue({ type: 'start', messageId: 'answer' })
    feed.enqueue({ type: 'tool-input-available', toolCallId: 'write', toolName: 'Write', input: { path: 'file.txt' } })
    feed.enqueue({ type: 'tool-approval-request', toolCallId: 'write', approvalId: 'approval-write' })
    await vi.waitFor(() => expect(view?.messages[0]?.parts[0]).toMatchObject({ state: 'approval-requested' }))
    expect(mgr.resolveToolApproval('denied-projection', 'write', 'approval-write', approved)).toBe(true)
    feed.enqueue({ type: 'tool-output-error', toolCallId: 'write', errorText: 'The user denied this write.' })
    feed.enqueue({ type: 'finish' })
    feed.close()
    await vi.waitFor(() => expect(listener.doneResults).toHaveLength(1))
    const expected = {
      state: approved ? 'output-error' : 'output-denied',
      approval: { id: 'approval-write', approved }
    }
    expect(listener.doneResults[0].finalMessage?.parts[0]).toMatchObject(expected)
    expect(view?.messages[0]?.parts[0]).toMatchObject(expected)
    mgr.detachProjection(sender, 'subscription')
    sender.emit('destroyed')
  })

  // A replacement must reach subscribers and terminal persistence without reintroducing withdrawn text.
  it('publishes authoritative replacements and drains the final update before completion', async () => {
    const controller = controlledMessageSource()
    mockStreamText.mockResolvedValueOnce(controller.source)
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as Electron.WebContents
    let view: MessageProjectionView | null = null
    view = await mgr.attachProjection(sender, 'native-topic', 'native-subscription', (update) => {
      if (view && update.type !== 'parts') view = applyMessageProjectionUpdate(view, update)!
    })
    const listener = new FakeListener('native-result')
    startSingle(mgr, { topicId: 'native-topic', modelId: 'p::m', request: req('native-topic'), listeners: [listener] })
    controller.enqueue({ type: 'control', chunk: { type: 'start' } })
    controller.enqueue({
      type: 'message',
      entries: [{ partId: 'withdrawn', pos: 1, payload: { type: 'text', text: 'Withdrawn body' } }]
    })
    await vi.waitFor(() => expect(view?.messages[0]?.parts[0]).toMatchObject({ text: 'Withdrawn body' }))
    const replay: CherryUIMessage[] = []
    const late = Object.assign(new FakeListener('late-reader'), {
      content: { snapshot: (message: CherryUIMessage) => replay.push(message), part: () => {} }
    })
    expect(mgr.addListener('native-topic', late)).toBe(true)
    expect(replay.at(-1)?.parts).toEqual([{ type: 'text', text: 'Withdrawn body' }])
    const replacement: CherryUIMessage['parts'] = [{ type: 'text', text: 'Replacement', state: 'done' }]
    controller.enqueue({ type: 'message', entries: [{ partId: 'replacement', pos: 1, payload: replacement[0] }] })
    controller.close()
    await vi.waitFor(() => expect(listener.doneResults).toHaveLength(1))
    expect(listener.doneResults[0].finalMessage?.parts).toEqual(replacement)
    expect(replay.at(-1)?.parts).toEqual(replacement)
    expect(view?.messages[0].parts).toEqual(replacement)
    mgr.detachProjection(sender, 'native-subscription')
    sender.emit('destroyed')
  })

  it('delivers a part suffix and gives late readers the same accumulated content', async () => {
    const topicId = 'part-append-topic'
    const controller = controlledMessageSource()
    mockStreamText.mockResolvedValueOnce(controller.source)
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as Electron.WebContents
    const frames: MessageProjectionUpdate[] = []
    await mgr.attachProjection(sender, topicId, 'part-subscription', (update) => frames.push(update))
    const received: AgentPartChange[] = []
    const listener = Object.assign(new FakeListener('part-terminal'), {
      content: { snapshot: () => {}, part: (change: AgentPartChange) => received.push(change) }
    })
    startSingle(mgr, { topicId, modelId: 'p::m', request: req(topicId), listeners: [listener] })
    controller.enqueue({
      type: 'message',
      entries: [{ partId: 'stable-part', pos: 1, payload: { type: 'text', text: 'First', state: 'streaming' } }]
    })
    await vi.waitFor(() => expect(frames.at(-1)?.patches[0]?.type).toBe('message'))
    const read = vi.spyOn(controller.source, 'readParts')
    controller.enqueue({ type: 'part-append', partId: 'stable-part', text: ' suffix' }, [
      { partId: 'stable-part', pos: 1, payload: { type: 'text', text: 'First suffix', state: 'streaming' } }
    ])
    await vi.waitFor(() =>
      expect(frames.at(-1)?.patches).toEqual([{ type: 'part-append', partId: 'stable-part', text: ' suffix' }])
    )
    expect(received).toEqual([{ type: 'part-append', partId: 'stable-part', text: ' suffix' }])
    expect(read).not.toHaveBeenCalled()
    const replay: CherryUIMessage[] = []
    expect(
      mgr.addListener(
        topicId,
        Object.assign(new FakeListener('late-reader'), {
          content: { snapshot: (value: CherryUIMessage) => replay.push(value), part: () => {} }
        })
      )
    ).toBe(true)
    expect(replay.at(-1)?.parts[0]).toMatchObject({ text: 'First suffix' })
    controller.close()
    await vi.waitFor(() =>
      expect(listener.doneResults[0]?.finalMessage?.parts[0]).toMatchObject({ text: 'First suffix' })
    )
    sender.emit('destroyed')
  })

  // Host approval decisions bypass the SDK stream; later snapshots must not resurrect the old card.
  it('projects a resolved approval immediately and keeps it resolved on later SDK snapshots', async () => {
    const feed = controlledStream()
    mockStreamText.mockResolvedValueOnce(feed.stream)
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as Electron.WebContents
    let view: MessageProjectionView | null = null
    view = await mgr.attachProjection(sender, 'approval-projection', 'subscription', (update) => {
      if (view && update.type !== 'parts') view = applyMessageProjectionUpdate(view, update)!
    })
    startSingle(mgr, {
      topicId: 'approval-projection',
      modelId: 'p::m',
      request: req('approval-projection'),
      listeners: []
    })
    feed.enqueue({ type: 'start', messageId: 'answer' })
    feed.enqueue({ type: 'tool-input-available', toolCallId: 'call', toolName: 'Read', input: {} })
    feed.enqueue({ type: 'tool-approval-request', toolCallId: 'call', approvalId: 'approval' })
    await vi.waitFor(() => expect(view?.messages[0]?.parts[0]).toMatchObject({ state: 'approval-requested' }))
    expect(mgr.resolveToolApproval('approval-projection', 'call', 'approval', true)).toBe(true)
    await vi.waitFor(() =>
      expect(view?.messages[0]?.parts[0]).toMatchObject({ state: 'approval-responded', approval: { approved: true } })
    )
    feed.enqueue({ type: 'tool-input-available', toolCallId: 'call', toolName: 'Read', input: { progress: 1 } })
    feed.enqueue({ type: 'text-start', id: 'text' })
    feed.enqueue({ type: 'text-delta', id: 'text', delta: 'waiting for tool' })
    await vi.waitFor(() => expect(view?.messages[0]?.parts[1]).toMatchObject({ text: 'waiting for tool' }))
    expect(view?.messages[0].parts[0]).toMatchObject({ state: 'approval-responded', approval: { approved: true } })
    feed.enqueue({ type: 'tool-approval-request', toolCallId: 'call', approvalId: 'next' })
    await vi.waitFor(() =>
      expect(view?.messages[0]?.parts[0]).toMatchObject({ state: 'approval-requested', approval: { id: 'next' } })
    )
    feed.close()
    await vi.advanceTimersByTimeAsync(0)
    mgr.detachProjection(sender, 'subscription')
    sender.emit('destroyed')
  })

  it('clears a pending approval when an Agent denies the tool through a part update', async () => {
    const topicId = 'native-denial'
    const feed = controlledMessageSource()
    mockStreamText.mockResolvedValueOnce(feed.source)
    startSingle(mgr, { topicId, modelId: 'p::m', request: req(topicId), listeners: [] })
    feed.enqueue({
      type: 'control',
      chunk: { type: 'tool-approval-request', toolCallId: 'call', approvalId: 'approval' }
    })
    const anchors = () =>
      (sharedCacheStore.get(`topic.stream.statuses.${topicId}`) as { awaitingApprovalAnchors?: unknown[] } | undefined)
        ?.awaitingApprovalAnchors
    await vi.waitFor(() => expect(anchors()).toHaveLength(1))
    feed.enqueue({
      type: 'part-put',
      partId: 'tool',
      archiveMessageId: 'reply',
      part: {
        type: 'dynamic-tool',
        toolName: 'Read',
        toolCallId: 'call',
        input: {},
        state: 'output-denied',
        approval: { id: 'approval', approved: false }
      }
    })
    expect(anchors()).toEqual([])
    feed.close()
  })

  it('publishes an Agent approval decision while its native tool is still waiting', async () => {
    const topicId = 'native-approval'
    const feed = controlledMessageSource()
    mockStreamText.mockResolvedValueOnce(feed.source)
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as Electron.WebContents
    let view: MessageProjectionView | null = null
    view = await mgr.attachProjection(sender, topicId, 'native-approval-subscription', (update) => {
      if (view && update.type !== 'parts') view = applyMessageProjectionUpdate(view, update)!
    })
    startSingle(mgr, { topicId, modelId: 'p::m', request: req(topicId), listeners: [] })
    feed.enqueue({
      type: 'control',
      chunk: { type: 'tool-approval-request', toolCallId: 'call', approvalId: 'approval' }
    })
    feed.enqueue({
      type: 'message',
      entries: [
        {
          partId: 'tool',
          pos: 1,
          payload: {
            type: 'dynamic-tool',
            toolName: 'Read',
            toolCallId: 'call',
            input: {},
            state: 'approval-requested',
            approval: { id: 'approval' }
          }
        }
      ]
    })
    await vi.waitFor(() => expect(view?.messages[0]?.parts[0]).toMatchObject({ state: 'approval-requested' }))
    expect(mgr.resolveToolApproval(topicId, 'call', 'approval', true)).toBe(true)
    expect(view?.messages[0]?.parts[0]).toMatchObject({ state: 'approval-responded', approval: { approved: true } })
    expect(view?.messages[0]?.metadata?.stats?.runtimeTiming?.spans).toContainEqual(
      expect.objectContaining({ kind: 'approval-wait', toolCallId: 'call', completedAt: expect.any(Number) })
    )
    feed.close()
    sender.emit('destroyed')
  })

  describe('streamPrompt', () => {
    it.each([true, false])('keeps the original exception restricted to prompt streams (%s)', async (prompt) => {
      vi.useRealTimers()
      const original = new APICallError({
        message: 'Provider refused request',
        url: 'https://private.invalid',
        requestBodyValues: { secret: 'request-secret' },
        statusCode: 400
      })
      mockStreamText.mockRejectedValueOnce(original)
      const onError = vi.fn<(result: StreamErrorResult, original?: unknown) => void>()
      const listener: StreamListener = {
        id: 'exception-listener',
        onChunk: () => {},
        onDone: () => {},
        onPaused: () => {},
        onError,
        isAlive: () => true
      }
      if (prompt) {
        mgr.streamPrompt({ streamId: 'test-prompt', uniqueModelId: 'provider-a::model-a', prompt: 'hello', listener })
      } else {
        startSingle(mgr, {
          topicId: 'test-chat',
          modelId: 'provider-a::model-a',
          request: req('test-chat'),
          listeners: [listener]
        })
      }
      await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce())
      expect(onError.mock.calls[0][1]).toBe(prompt ? original : undefined)
      expect(JSON.stringify(onError.mock.calls[0][0].error)).not.toContain('request-secret')
    })

    it('forwards context ownership to AiService.streamText', () => {
      mgr.streamPrompt({
        streamId: 'gateway-request-1',
        uniqueModelId: 'provider-a::model-a',
        messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'hello' }] }],
        listener: new FakeListener('gateway:request-1'),
        contextOwner: 'caller'
      })

      expect(mockStreamText).toHaveBeenCalledWith(
        expect.objectContaining({
          conversation: { id: 'gateway-request-1', topicId: 'gateway-request-1' },
          contextOwner: 'caller'
        })
      )
    })

    it('makes an anonymous prompt stream its own conversation', () => {
      mgr.streamPrompt({
        streamId: 'gateway-request-1',
        uniqueModelId: 'provider-a::model-a',
        messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'hello' }] }],
        listener: new FakeListener('gateway:request-1')
      })

      expect(mockStreamText).toHaveBeenCalledWith(
        expect.objectContaining({ conversation: { id: 'gateway-request-1', topicId: 'gateway-request-1' } })
      )
    })

    it('carries a signed-out CherryAI opt-in onto the stream request', () => {
      mgr.streamPrompt({
        streamId: 'translate-1',
        uniqueModelId: 'provider-a::model-a',
        prompt: 'hello',
        listener: new FakeListener('translate-1'),
        utilityTask: true
      })

      expect(mockStreamText).toHaveBeenCalledWith(expect.objectContaining({ utilityTask: true }))
    })

    it('keeps the Agent conversation without an active usage record', () => {
      mgr.streamPrompt({
        streamId: 'gateway-request-1',
        conversationId: 'session-1',
        uniqueModelId: 'provider-a::model-a',
        prompt: 'hello',
        listener: new FakeListener('gateway:request-1')
      })
      expect(mockStreamText).toHaveBeenCalledWith(
        expect.objectContaining({ conversation: { id: 'session-1', topicId: 'gateway-request-1' } })
      )
    })

    it('keeps a trusted Agent SDK call in its agent session conversation', () => {
      mgr.streamPrompt({
        streamId: 'gateway-request-1',
        uniqueModelId: 'provider-a::model-a',
        messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'hello' }] }],
        listener: new FakeListener('gateway:request-1'),
        contextOwner: 'caller',
        tokenUsageSource: 'agent',
        usageContext: {
          agentSessionId: 'session-1',
          assistantMessageId: 'message-1',
          source: null
        }
      })

      expect(mockStreamText).toHaveBeenCalledWith(
        expect.objectContaining({
          conversation: { id: 'session-1', topicId: 'gateway-request-1' },
          tokenUsageSource: 'agent'
        })
      )
    })
  })

  describe('approval notifications', () => {
    it('publishes each persistent approval id once', () => {
      vi.setSystemTime(1_000)
      startSingle(mgr, {
        topicId: 'topic-1',
        modelId: 'provider-a::model-a',
        request: req('topic-1'),
        listeners: [new FakeListener('wc:1')],
        isPersistentConversation: true
      })
      const approvalChunk = {
        type: 'tool-approval-request',
        approvalId: 'approval-1',
        toolCallId: 'tool-call-1'
      } as UIMessageChunk

      mgr.onChunk('topic-1', 'provider-a::model-a', approvalChunk)
      mgr.onChunk('topic-1', 'provider-a::model-a', approvalChunk)
      mgr.onChunk('topic-1', 'provider-a::model-a', {
        type: 'tool-output-available',
        toolCallId: 'tool-call-1',
        output: 'approved'
      })
      mgr.onChunk('topic-1', 'provider-a::model-a', approvalChunk)
      mgr.onChunk('topic-1', 'provider-a::model-a', {
        ...approvalChunk,
        approvalId: 'approval-2'
      } as UIMessageChunk)

      expect(approvalRequestedEvents).toEqual([
        { topicId: 'topic-1', approvalId: 'approval-1', requestedAt: 1_000 },
        { topicId: 'topic-1', approvalId: 'approval-2', requestedAt: 1_000 }
      ])
    })

    it('does not publish automatically approved tool execution', () => {
      startSingle(mgr, {
        topicId: 'topic-1',
        modelId: 'provider-a::model-a',
        request: req('topic-1'),
        listeners: [new FakeListener('wc:1')],
        isPersistentConversation: true
      })

      mgr.onChunk('topic-1', 'provider-a::model-a', {
        type: 'tool-input-available',
        toolCallId: 'tool-call-1',
        toolName: 'read_file',
        input: {}
      })

      expect(approvalRequestedEvents).toEqual([])
    })

    it('does not publish approval requests for temporary streams', () => {
      startSingle(mgr, {
        topicId: 'temporary-1',
        modelId: 'provider-a::model-a',
        request: req('temporary-1'),
        listeners: [new FakeListener('wc:1')],
        isPersistentConversation: false
      })

      mgr.onChunk('temporary-1', 'provider-a::model-a', {
        type: 'tool-approval-request',
        approvalId: 'approval-1',
        toolCallId: 'tool-call-1'
      })

      expect(approvalRequestedEvents).toEqual([])
    })
  })

  // ── send (start path) ──────────────────────────────────────────────

  describe('send (start)', () => {
    it('reports whether any stream can still persist turn state', () => {
      expect(mgr.hasLiveStreams()).toBe(false)

      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })

      expect(mgr.hasLiveStreams()).toBe(true)
    })

    it('throws on duplicate modelId within a single send call', () => {
      const request = req('a')
      expect(() =>
        mgr.send({
          topicId: 'a',
          models: [
            { modelId: 'provider-a::model-a', request },
            { modelId: 'provider-a::model-a', request }
          ],
          listeners: [new FakeListener('l:a')]
        })
      ).toThrow('duplicate modelId')
      expect(mockStreamText).not.toHaveBeenCalled()
      expect(mgr.inspect('a')).toBeUndefined()
    })

    it('no-ops an enqueue-only send (empty models, not live) instead of throwing', () => {
      // A steer landing in the inter-turn drain window reaches send with no models and no live
      // stream: the user message is already persisted, so send must not require a model nor start
      // a stream — just return without effect.
      const result = mgr.send({ topicId: 'a', models: [], listeners: [new FakeListener('l:a')] })

      expect(result).toEqual({ mode: 'injected', activeExecutions: [] })
      expect(mgr.inspect('a')).toBeUndefined()
    })

    it('aborts the agent-session turn controller for a pre-stream stop request', async () => {
      const turnAbortController = new AbortController()
      mockAbortPendingTurn.mockImplementationOnce((_sessionId, reason) => {
        turnAbortController.abort(reason)
        return true
      })
      const listener = new FakeListener('l:agent')

      mgr.abort('agent-session:session-1', 'user-requested')
      const snap = startSingle(mgr, {
        topicId: 'agent-session:session-1',
        modelId: 'provider-a::model-a',
        request: { ...req('agent-session:session-1'), messageId: 'assistant-paused' },
        listeners: [listener],
        abortController: turnAbortController
      })

      expect(snap.status).toBe('aborted')

      await vi.advanceTimersByTimeAsync(0)
      expect(listener.pausedResults).toHaveLength(1)
    })

    it('does not apply an old pre-stream stop request to a new agent-session turn controller', () => {
      const oldTurnAbortController = new AbortController()
      const newTurnAbortController = new AbortController()
      mockAbortPendingTurn.mockImplementationOnce((_sessionId, reason) => {
        oldTurnAbortController.abort(reason)
        return true
      })

      mgr.abort('agent-session:session-1', 'user-requested')
      const snap = startSingle(mgr, {
        topicId: 'agent-session:session-1',
        modelId: 'provider-a::model-a',
        request: { ...req('agent-session:session-1'), messageId: 'assistant-new' },
        listeners: [new FakeListener('l:agent')],
        abortController: newTurnAbortController
      })

      expect(snap.status).toBe('pending')
      expect(snap.executions[0].abortSignal.aborted).toBe(false)
      expect(oldTurnAbortController.signal.aborted).toBe(true)
      expect(newTurnAbortController.signal.aborted).toBe(false)
    })

    it('evicts finished stream and creates new one', async () => {
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l1:a')]
      })
      await mgr.onExecutionDone('a', 'provider-a::model-a')

      const s2 = startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l2:a')]
      })
      expect(s2.status).toBe('pending')
      expect(s2.executions).toHaveLength(1)
    })

    it.each(['success', 'error', 'paused'] as const)(
      'correlates a queued Agent turn with its submitted user on %s',
      async (outcome) => {
        const topicId = 'agent-session:s1'
        const modelId = 'provider-a::model-a'
        const wc = { id: 1, isDestroyed: () => false, send: vi.fn() }
        const old = mgr.startRuntimeTurn({
          topicId,
          modelId,
          request: req(topicId),
          listeners: [new WebContentsListener(wc as unknown as Electron.WebContents, topicId)]
        })
        const current = mgr.startRuntimeTurn({
          topicId,
          modelId,
          request: {
            ...req(topicId),
            messageId: 'queued-assistant',
            runtime: { kind: 'agent-session', sessionId: 's1', turnId: 'queued-turn' },
            messages: [
              { id: 'queued-user', role: 'user', parts: [] },
              { id: 'queued-assistant', role: 'assistant', parts: [] }
            ]
          },
          listeners: []
        })
        expect(current.activeExecutions[0].attemptId).not.toBe(old.activeExecutions[0].attemptId)
        if (outcome === 'error') await mgr.onExecutionError(topicId, modelId, error('context window exceeded'))
        else if (outcome === 'paused') {
          mgr.abort(topicId, 'user-requested')
          await mgr.onExecutionPaused(topicId, modelId)
        } else await mgr.onExecutionDone(topicId, modelId)
        expect(wc.send).toHaveBeenCalledWith(
          expect.anything(),
          outcome === 'error' ? 'ai.stream.error' : 'ai.stream.done',
          expect.objectContaining({
            topicId,
            executionId: modelId,
            attemptId: current.activeExecutions[0].attemptId,
            anchorMessageId: 'queued-assistant',
            userMessageId: 'queued-user'
          })
        )
      }
    )

    it('ignores chunks and terminal callbacks from a replaced runtime execution', async () => {
      vi.useRealTimers()
      const replaced = controlledStream()
      const current = controlledStream()
      mockStreamText.mockResolvedValueOnce(replaced.stream).mockResolvedValueOnce(current.stream)

      mgr.startRuntimeTurn({
        topicId: 'agent-session:s1',
        modelId: 'provider-a::model-a',
        request: req('agent-session:s1'),
        listeners: [new FakeListener('agent-runtime:replaced')]
      })
      await vi.waitFor(() => expect(mockStreamText).toHaveBeenCalledTimes(1))

      const currentListener = new FakeListener('agent-runtime:current')
      mgr.startRuntimeTurn({
        topicId: 'agent-session:s1',
        modelId: 'provider-a::model-a',
        request: req('agent-session:s1'),
        listeners: [currentListener]
      })
      await vi.waitFor(() => expect(mockStreamText).toHaveBeenCalledTimes(2))

      replaced.enqueue(chunk('stale'))
      replaced.close()
      await new Promise((resolve) => setTimeout(resolve, 25))

      expect(currentListener.chunks).toEqual([])
      expect(currentListener.doneResults).toEqual([])
      expect(currentListener.pausedResults).toEqual([])
      expect(currentListener.errorResults).toEqual([])
      expect(mgr.inspect('agent-session:s1')?.status).toBe('pending')

      current.close()
      await vi.waitFor(() => expect(currentListener.doneResults).toHaveLength(1))
    })
  })

  // ── send (inject path) ─────────────────────────────────────────────

  describe('send (inject)', () => {
    it('upserts listeners onto a live stream without calling streamText again', () => {
      const l1 = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [l1]
      })
      expect(mockStreamText).toHaveBeenCalledTimes(1)

      const l2 = new FakeListener('l:a') // same id → upsert
      // A live-topic inject carries no models (the running stream owns execution; a steer / agent
      // follow-up is enqueued separately by its provider). Non-empty models here is the refused race.
      const result = mgr.send({
        topicId: 'a',
        models: [],
        listeners: [l2]
      })

      expect(result.mode).toBe('injected')
      expect(result.activeExecutions).toEqual([expect.objectContaining({ executionId: 'provider-a::model-a' })])
      // No second streamText call — the live stream is reused.
      expect(mockStreamText).toHaveBeenCalledTimes(1)

      // Behaviour proves the listener was actually replaced: only l2 sees the chunk.
      mgr.onChunk('a', 'provider-a::model-a', chunk('x'))
      expect(l1.chunks).toHaveLength(0)
      expect(l2.chunks).toHaveLength(1)
    })

    it('refuses to inject a prepared turn onto a live topic (approval continue-conversation race)', () => {
      // A non-empty `models` reaching the inject path means a prepared turn (e.g. an approval
      // `continue-conversation`) raced a concurrent submit that started a live turn. send() runs under
      // the per-topic dispatch lock, so throwing here is atomic w.r.t. the racing submit — it must NOT
      // silently inject-drop the prepared models behind a success shape (the approved tool never runs).
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('wc:1')]
      })
      expect(mockStreamText).toHaveBeenCalledTimes(1)

      let admissionError: unknown
      try {
        mgr.send({
          topicId: 'a',
          models: [{ modelId: 'provider-a::model-a', request: req('a') }],
          listeners: [new FakeListener('wc:2')]
        })
      } catch (error) {
        admissionError = error
      }
      expect(admissionError).toBeInstanceOf(AiStreamAdmissionError)
      expect((admissionError as AiStreamAdmissionError).reason).toBe(aiStreamAdmissionReasons.TOPIC_BUSY)
      // No second stream launched; the live stream is untouched.
      expect(mockStreamText).toHaveBeenCalledTimes(1)
    })

    it('upserts an agent-session follow-up subscriber without restarting the stream', () => {
      startSingle(mgr, {
        topicId: 'agent-session:s1',
        modelId: 'provider-a::model-a',
        request: req('agent-session:s1'),
        listeners: [new FakeListener('l:a')]
      })
      expect(mockStreamText).toHaveBeenCalledTimes(1)

      const result = mgr.send({
        topicId: 'agent-session:s1',
        models: [],
        listeners: [new FakeListener('l:b')]
      })

      expect(result.mode).toBe('injected')
      expect(result.activeExecutions).toEqual([expect.objectContaining({ executionId: 'provider-a::model-a' })])
      expect(mockStreamText).toHaveBeenCalledTimes(1)
    })

    it('attaches a follow-up subscriber to a grace-period stream so the next turn carries it', async () => {
      // Drive an agent-session turn to terminal-but-kept-alive: the inter-turn
      // drain/grace window where the runtime will open the next turn.
      mockWillContinueTopic.mockReturnValue(true)
      const topicId = 'agent-session:s1'
      startSingle(mgr, {
        topicId,
        modelId: 'provider-a::model-a',
        request: req(topicId),
        listeners: [new FakeListener('l:a')]
      })
      await mgr.onExecutionDone(topicId, 'provider-a::model-a')
      // Settled stream is terminal-in-grace (not live), so a follow-up takes the
      // enqueue-only branch (models: []), not the live inject branch.
      expect(mgr.inspect(topicId)?.status).not.toBe('streaming')

      const result = mgr.send({ topicId, models: [], listeners: [new FakeListener('l:b')] })

      expect(result.mode).toBe('injected')
      expect(result.activeExecutions).toEqual([]) // enqueue-only branch, not inject
      // The follow-up subscriber must be attached to the grace stream so
      // startRuntimeTurn carries it into the next runtime turn instead of dropping it.
      expect(mgr.inspect(topicId)?.listenerIds).toContain('l:b')
    })
  })

  // ── multi-model start ──────────────────────────────────────────────

  describe('send (multi-model)', () => {
    it('launches one execution per model in a single call', () => {
      const listener = new FakeListener('l:a')
      const result = mgr.send({
        topicId: 'a',
        models: [
          { modelId: 'provider-a::model-a', request: req('a') },
          { modelId: 'provider-b::model-b', request: req('a') }
        ],
        listeners: [listener]
      })

      expect(result).toEqual({
        mode: 'started',
        activeExecutions: [
          {
            executionId: 'provider-a::model-a',
            attemptId: expect.any(Number),
            anchorMessageId: undefined
          },
          {
            executionId: 'provider-b::model-b',
            attemptId: expect.any(Number),
            anchorMessageId: undefined
          }
        ]
      })
      expect(mockStreamText).toHaveBeenCalledTimes(2)

      const snap = mgr.inspect('a')!
      expect(snap.executions).toHaveLength(2)
      expect(snap.isMultiModel).toBe(true)

      // Behaviour: the single shared listener receives from either execution.
      mgr.onChunk('a', 'provider-a::model-a', chunk('from-a'))
      expect(listener.chunks).toHaveLength(1)
    })

    it('publishes the highest topic attempt when the final execution has an older attempt', async () => {
      const listener = new FakeListener('l:watermark')
      const result = mgr.send({
        topicId: 'watermark-topic',
        models: [
          { modelId: 'provider-a::model-a', request: req('watermark-topic') },
          { modelId: 'provider-b::model-b', request: req('watermark-topic') }
        ],
        listeners: [listener]
      })
      const olderAttempt = result.activeExecutions[0].attemptId
      const newerAttempt = result.activeExecutions[1].attemptId

      await mgr.onExecutionDone('watermark-topic', 'provider-b::model-b')
      await mgr.onExecutionDone('watermark-topic', 'provider-a::model-a')

      expect(listener.doneResults[0]).toMatchObject({
        attemptId: newerAttempt,
        isTopicDone: false
      })
      expect(listener.doneResults[0]).not.toHaveProperty('topicAttemptWatermark')
      expect(listener.doneResults[1]).toMatchObject({
        attemptId: olderAttempt,
        isTopicDone: true,
        topicAttemptWatermark: newerAttempt
      })
    })

    it('keeps a live sibling open when another execution terminal persistence fails', async () => {
      const topicId = 'persistence-failure-topic'
      const failedModelId = 'provider-a::model-a'
      const liveModelId = 'provider-b::model-b'
      const renderer = new FakeListener('wc:persistence-failure')
      const persistence = new FakeListener('persistence:sqlite:persistence-failure', 'persistence')
      persistence.onDoneImpl = (result) => {
        if (result.modelId !== failedModelId) return
        mgr.broadcastTopicError(topicId, failedModelId, error('write failed'))
        throw new TerminalPersistenceError('write failed')
      }
      const started = mgr.send({
        topicId,
        models: [
          { modelId: failedModelId, request: req(topicId) },
          { modelId: liveModelId, request: req(topicId) }
        ],
        listeners: [renderer, persistence]
      })

      await mgr.onExecutionDone(topicId, failedModelId)

      expect(renderer.doneResults).toEqual([])
      expect(renderer.errorResults).toEqual([
        expect.objectContaining({
          modelId: failedModelId,
          attemptId: started.activeExecutions[0].attemptId,
          isTopicDone: false
        })
      ])
      expect(renderer.errorResults[0]).not.toHaveProperty('topicAttemptWatermark')

      mgr.onChunk(topicId, liveModelId, chunk('still streaming'))
      expect(renderer.chunks).toEqual([chunk('still streaming')])

      await mgr.onExecutionDone(topicId, liveModelId)
      expect(renderer.doneResults).toEqual([
        expect.objectContaining({
          modelId: liveModelId,
          isTopicDone: true,
          topicAttemptWatermark: started.activeExecutions[1].attemptId
        })
      ])
    })

    it('replaces one terminal execution in place without reordering its live sibling', async () => {
      const topicId = 'retry-topic'
      mockGetMessageById.mockImplementation((id) => ({
        id,
        role: 'assistant',
        topicId,
        parentId: 'user-1',
        siblingsGroupId: 7
      }))
      const first = mgr.send({
        topicId,
        models: [
          {
            modelId: 'provider-a::model-a',
            request: { ...req(topicId), messageId: 'assistant-a' }
          },
          {
            modelId: 'provider-b::model-b',
            request: { ...req(topicId), messageId: 'assistant-b' }
          }
        ],
        listeners: [new FakeListener('l:retry')],
        siblingsGroupId: 7
      })
      const firstAttemptId = first.activeExecutions[0].attemptId
      await mgr.onExecutionError(topicId, 'provider-a::model-a', error('first attempt failed'))

      const retry = mgr.send({
        topicId,
        models: [
          {
            modelId: 'provider-a::model-a',
            request: { ...req(topicId), messageId: 'assistant-a' },
            seedFromEmpty: true
          }
        ],
        listeners: [new FakeListener('l:retry')],
        siblingsGroupId: 7,
        liveExecutionChange: { mode: 'replace', parentAnchorId: 'user-1', siblingsGroupId: 7 }
      })

      const snapshot = mgr.inspect(topicId)!
      expect(snapshot.executions.map((execution) => execution.modelId)).toEqual([
        'provider-a::model-a',
        'provider-b::model-b'
      ])
      expect(snapshot.executions.map((execution) => execution.anchorMessageId)).toEqual(['assistant-a', 'assistant-b'])
      expect(snapshot.executions[0].attemptId).not.toBe(firstAttemptId)
      expect(snapshot.executions[0].seedFromEmpty).toBe(true)
      expect(snapshot.executions[0].status).toBe('streaming')
      expect(snapshot.executions[1].status).toBe('streaming')
      expect(retry.activeExecutions).toEqual([
        {
          executionId: 'provider-a::model-a',
          attemptId: snapshot.executions[0].attemptId,
          anchorMessageId: 'assistant-a',
          seedFromEmpty: true
        }
      ])
    })

    it('rejects retry admission when the selected assistant is not in the current live reply group', async () => {
      const topicId = 'unrelated-retry-topic'
      mockGetMessageById.mockImplementation((id) => ({
        id,
        role: 'assistant',
        topicId,
        parentId: 'user-1',
        siblingsGroupId: 7
      }))
      mgr.send({
        topicId,
        models: [
          {
            modelId: 'provider-b::model-b',
            request: { ...req(topicId), messageId: 'current-assistant' }
          }
        ],
        listeners: [new FakeListener('l:current')]
      })

      await expect(
        mgr.awaitExecutionRetry(topicId, 'provider-a::model-a', 'historical-assistant', 'user-1')
      ).rejects.toMatchObject({ reason: aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP })
      await expect(
        mgr.awaitExecutionRetry(topicId, 'provider-b::model-b', 'different-anchor', 'user-1')
      ).rejects.toMatchObject({ reason: aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP })
      expect(() =>
        mgr.send({
          topicId,
          models: [
            {
              modelId: 'provider-b::model-b',
              request: { ...req(topicId), messageId: 'historical-assistant' }
            }
          ],
          listeners: [],
          liveExecutionChange: { mode: 'replace', parentAnchorId: 'user-1', siblingsGroupId: 7 }
        })
      ).toThrow(aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP)

      expect(mgr.inspect(topicId)?.executions).toEqual([
        expect.objectContaining({ modelId: 'provider-b::model-b', anchorMessageId: 'current-assistant' })
      ])
    })

    it('maps a missing persisted reply-group anchor to the live-group admission reason', () => {
      mockGetMessageById.mockImplementation(() => {
        throw DataApiErrorFactory.notFound('Message', 'missing-assistant')
      })

      expect(() =>
        mgr.admitLiveExecutionChange('missing-anchor-topic', {
          mode: 'replace',
          modelId: 'provider-a::model-a',
          anchorMessageId: 'missing-assistant',
          parentAnchorId: 'user-1'
        })
      ).toThrow(aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP)
    })

    it('propagates database faults while checking a persisted reply-group anchor', () => {
      const databaseError = new Error('database unavailable')
      mockGetMessageById.mockImplementation(() => {
        throw databaseError
      })

      expect(() =>
        mgr.admitLiveExecutionChange('database-fault-topic', {
          mode: 'replace',
          modelId: 'provider-a::model-a',
          anchorMessageId: 'assistant-a',
          parentAnchorId: 'user-1'
        })
      ).toThrow(databaseError)
    })

    it('admits another failed sibling into a retry stream for the same persisted reply group', async () => {
      const topicId = 'retry-all-topic'
      mockGetMessageById.mockImplementation((id) => ({
        id,
        role: 'assistant',
        topicId,
        parentId: 'user-1',
        siblingsGroupId: 7
      }))
      mgr.send({
        topicId,
        models: [
          {
            modelId: 'provider-a::model-a',
            request: { ...req(topicId), messageId: 'assistant-a' }
          }
        ],
        listeners: [new FakeListener('l:retry-all')],
        siblingsGroupId: 7
      })

      await expect(
        mgr.awaitExecutionRetry(topicId, 'provider-b::model-b', 'assistant-b', 'user-1', 7)
      ).resolves.toEqual({ mode: 'append-live', groupAnchorMessageId: 'assistant-a' })
      await expect(mgr.awaitExecutionRetry(topicId, 'provider-b::model-b', 'assistant-a', 'user-1', 7)).rejects.toThrow(
        aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP
      )
      await expect(mgr.awaitExecutionRetry(topicId, 'provider-b::model-b', 'assistant-b', 'user-1')).rejects.toThrow(
        aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP
      )
    })

    it('appends a new model execution after the existing live group without replacing its members', () => {
      const topicId = 'append-topic'
      mockGetMessageById.mockImplementation((id) => ({
        id,
        role: 'assistant',
        topicId,
        parentId: 'user-1',
        siblingsGroupId: 7
      }))
      mgr.send({
        topicId,
        models: [
          {
            modelId: 'provider-a::model-a',
            request: { ...req(topicId), messageId: 'assistant-a' }
          },
          {
            modelId: 'provider-b::model-b',
            request: { ...req(topicId), messageId: 'assistant-b' }
          }
        ],
        listeners: [new FakeListener('l:initial')],
        siblingsGroupId: 7
      })

      expect(() =>
        mgr.send({
          topicId,
          models: [
            {
              modelId: 'provider-c::model-c',
              request: { ...req(topicId), messageId: 'assistant-c' }
            }
          ],
          listeners: [],
          liveExecutionChange: {
            mode: 'append',
            groupAnchorMessageId: 'historical-assistant',
            parentAnchorId: 'user-1',
            siblingsGroupId: 7
          }
        })
      ).toThrow(aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP)

      mockGetMessageById.mockImplementationOnce((id) => ({
        id,
        role: 'assistant',
        topicId,
        parentId: 'another-user',
        siblingsGroupId: 7
      }))
      expect(() =>
        mgr.send({
          topicId,
          models: [
            {
              modelId: 'provider-c::model-c',
              request: { ...req(topicId), messageId: 'assistant-c' }
            }
          ],
          listeners: [],
          siblingsGroupId: 7,
          liveExecutionChange: {
            mode: 'append',
            groupAnchorMessageId: 'assistant-a',
            parentAnchorId: 'user-1',
            siblingsGroupId: 7
          }
        })
      ).toThrow(aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP)
      expect(mockStreamText).toHaveBeenCalledTimes(2)

      const appended = mgr.send({
        topicId,
        models: [
          {
            modelId: 'provider-c::model-c',
            request: { ...req(topicId), messageId: 'assistant-c' }
          }
        ],
        listeners: [new FakeListener('l:append')],
        siblingsGroupId: 7,
        liveExecutionChange: {
          mode: 'append',
          groupAnchorMessageId: 'assistant-a',
          parentAnchorId: 'user-1',
          siblingsGroupId: 7
        }
      })

      const snapshot = mgr.inspect(topicId)!
      expect(snapshot.executions.map((execution) => execution.modelId)).toEqual([
        'provider-a::model-a',
        'provider-b::model-b',
        'provider-c::model-c'
      ])
      expect(snapshot.executions.map((execution) => execution.anchorMessageId)).toEqual([
        'assistant-a',
        'assistant-b',
        'assistant-c'
      ])
      expect(appended.activeExecutions).toEqual([
        {
          executionId: 'provider-c::model-c',
          attemptId: snapshot.executions[2].attemptId,
          anchorMessageId: 'assistant-c'
        }
      ])
      expect(snapshot.isMultiModel).toBe(true)
      expect(mockStreamText).toHaveBeenCalledTimes(3)

      expect(() =>
        mgr.send({
          topicId,
          models: [{ modelId: 'provider-c::model-c', request: req(topicId) }],
          listeners: [],
          liveExecutionChange: {
            mode: 'append',
            groupAnchorMessageId: 'assistant-a',
            parentAnchorId: 'user-1',
            siblingsGroupId: 7
          }
        })
      ).toThrow(aiStreamAdmissionReasons.MODEL_ALREADY_IN_LIVE_GROUP)
      expect(mockStreamText).toHaveBeenCalledTimes(3)
    })

    it('uses the same admission reason during preflight and final live-group handoff', () => {
      const topicId = 'consistent-admission-topic'
      mockGetMessageById.mockImplementation((id) => ({
        id,
        role: 'assistant',
        topicId,
        parentId: 'user-1',
        siblingsGroupId: 7
      }))
      mgr.send({
        topicId,
        models: [{ modelId: 'provider-a::model-a', request: { ...req(topicId), messageId: 'assistant-a' } }],
        listeners: [],
        siblingsGroupId: 7
      })

      let preflightError: unknown
      try {
        mgr.admitLiveExecutionChange(topicId, {
          mode: 'append',
          modelId: 'provider-a::model-a',
          targetMessageId: 'assistant-a',
          parentAnchorId: 'user-1',
          siblingsGroupId: 7
        })
      } catch (error) {
        preflightError = error
      }

      let handoffError: unknown
      try {
        mgr.send({
          topicId,
          models: [{ modelId: 'provider-a::model-a', request: req(topicId) }],
          listeners: [],
          liveExecutionChange: {
            mode: 'append',
            groupAnchorMessageId: 'assistant-a',
            parentAnchorId: 'user-1',
            siblingsGroupId: 7
          }
        })
      } catch (error) {
        handoffError = error
      }

      expect(preflightError).toBeInstanceOf(AiStreamAdmissionError)
      expect(handoffError).toBeInstanceOf(AiStreamAdmissionError)
      expect((preflightError as AiStreamAdmissionError).reason).toBe(
        aiStreamAdmissionReasons.MODEL_ALREADY_IN_LIVE_GROUP
      )
      expect((handoffError as AiStreamAdmissionError).reason).toBe((preflightError as AiStreamAdmissionError).reason)
    })

    it('accepts the exact live anchor after its persisted sibling group is backfilled', () => {
      const topicId = 'backfilled-group-topic'
      mgr.send({
        topicId,
        models: [{ modelId: 'provider-a::model-a', request: { ...req(topicId), messageId: 'assistant-a' } }],
        listeners: []
      })
      mockGetMessageById.mockImplementation((id) => ({
        id,
        role: 'assistant',
        topicId,
        parentId: 'user-1',
        siblingsGroupId: 7
      }))

      const result = mgr.send({
        topicId,
        models: [{ modelId: 'provider-b::model-b', request: { ...req(topicId), messageId: 'assistant-b' } }],
        listeners: [],
        siblingsGroupId: 7,
        liveExecutionChange: {
          mode: 'append',
          groupAnchorMessageId: 'assistant-a',
          parentAnchorId: 'user-1',
          siblingsGroupId: 7
        }
      })

      expect(result.mode).toBe('started')
      expect(mgr.inspect(topicId)?.executions.map((execution) => execution.anchorMessageId)).toEqual([
        'assistant-a',
        'assistant-b'
      ])
    })

    it('starts a fresh stream instead of appending to a terminal grace-period group', async () => {
      const topicId = 'settled-append-topic'
      mgr.send({
        topicId,
        models: [
          {
            modelId: 'provider-a::model-a',
            request: { ...req(topicId), messageId: 'assistant-a' }
          }
        ],
        listeners: [new FakeListener('l:initial')]
      })
      await mgr.onExecutionDone(topicId, 'provider-a::model-a')

      const fallback = mgr.send({
        topicId,
        models: [
          {
            modelId: 'provider-b::model-b',
            request: { ...req(topicId), messageId: 'assistant-b' }
          }
        ],
        listeners: [new FakeListener('l:fallback')],
        liveExecutionChange: {
          mode: 'append',
          groupAnchorMessageId: 'assistant-a',
          parentAnchorId: 'user-1',
          siblingsGroupId: 7
        }
      })

      expect(fallback.mode).toBe('started')
      expect(mgr.inspect(topicId)?.executions).toEqual([
        expect.objectContaining({ modelId: 'provider-b::model-b', anchorMessageId: 'assistant-b' })
      ])
    })

    it('tags every chunk with its sourceModelId (single- and multi-model)', () => {
      // Multi-model: each chunk carries the model that produced it.
      const multi = new FakeListener('l:multi')
      mgr.send({
        topicId: 'a',
        models: [
          { modelId: 'provider-a::model-a', request: req('a') },
          { modelId: 'provider-b::model-b', request: req('a') }
        ],
        listeners: [multi]
      })
      mgr.onChunk('a', 'provider-b::model-b', chunk('hi'))
      expect(multi.chunkSources).toEqual(['provider-b::model-b'])

      // Single-model: tagging is unconditional now — renderers all run
      // through per-execution `ExecutionStreamCollector`, which relies
      // on the modelId tag to demux chunks.
      const single = new FakeListener('l:single')
      startSingle(mgr, {
        topicId: 'b',
        modelId: 'provider-c::model-c',
        request: req('b'),
        listeners: [single]
      })
      mgr.onChunk('b', 'provider-c::model-c', chunk('ho'))
      expect(single.chunkSources).toEqual(['provider-c::model-c'])
    })

    it('tags single-model chunks consistently after the transitional flag was removed', () => {
      const listener = new FakeListener('l:flag')
      mgr.send({
        topicId: 'c',
        models: [{ modelId: 'provider-d::model-d', request: req('c') }],
        listeners: [listener]
      })
      mgr.onChunk('c', 'provider-d::model-d', chunk('tagged'))
      expect(listener.chunkSources).toEqual(['provider-d::model-d'])
    })
  })

  // ── onChunk (multicast) ─────────────────────────────────────────

  describe('onChunk', () => {
    it('multicasts to all alive listeners', () => {
      const l1 = new FakeListener('l1:a')
      const l2 = new FakeListener('l2:a')
      startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [l1, l2] })

      mgr.onChunk('a', 'provider-a::model-a', chunk('hi'))

      expect(l1.chunks).toEqual([chunk('hi')])
      expect(l2.chunks).toEqual([chunk('hi')])
    })

    it('removes dead listeners and skips delivery to them', () => {
      const alive = new FakeListener('alive:a')
      const dead = new FakeListener('dead:a')
      dead.alive = false

      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [alive, dead]
      })
      mgr.onChunk('a', 'provider-a::model-a', chunk('x'))

      expect(alive.chunks).toHaveLength(1)
      expect(dead.chunks).toHaveLength(0)
      // The dead listener was removed from the map during delivery.
      expect(mgr.inspect('a')!.listenerIds).not.toContain('dead:a')
    })

    it('buffers chunks and replays to late-joining listener', () => {
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('early:a')]
      })
      mgr.onChunk('a', 'provider-a::model-a', chunk('a'))
      mgr.onChunk('a', 'provider-a::model-a', chunk('b'))

      const late = new FakeListener('late:a')
      mgr.addListener('a', late)

      // Contiguous same-part deltas merge into one buffer entry on ingest.
      expect(late.chunks).toEqual([chunk('ab')])
    })

    it('does not deliver to a non-streaming topic', async () => {
      const l = new FakeListener('l:a')
      startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [l] })
      await mgr.onExecutionDone('a', 'provider-a::model-a')

      mgr.onChunk('a', 'provider-a::model-a', chunk('late'))
      expect(l.chunks).toHaveLength(0)
    })

    it('backgroundMode=abort aborts the stream when all listeners go dead', () => {
      // Fresh manager with the abort policy configured at construction time,
      // rather than poking runtime state on the default instance.
      const abortMgr = createManager({ backgroundMode: 'abort' })
      const listener = new FakeListener('l:a')
      startSingle(abortMgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })

      // Next chunk delivery scrubs the dead listener, finds size === 0,
      // and triggers abort so the execution exits via the paused path.
      listener.alive = false
      abortMgr.onChunk('a', 'provider-a::model-a', chunk('late'))

      const snap = abortMgr.inspect('a')!
      expect(snap.status).toBe('aborted')
      expect(snap.executions[0].abortSignal.aborted).toBe(true)
    })
  })

  // ── onExecutionDone ─────────────────────────────────────────────

  describe('onExecutionDone', () => {
    // The "dispatches finalMessage to listeners" behaviour is covered by
    // `live finalMessage accumulation > writes exec.finalMessage via the
    // accumulator before the terminal event fires` — that test drives a
    // real stream end-to-end and asserts listener.doneResults[0].finalMessage
    // is the same reference the manager holds.

    it('maps paused status to aborted state', async () => {
      const l = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [l]
      })
      mgr.abort('a', 'test-pause')

      // Drain the microtask chain that follows the abort propagating through
      // the pipeStreamLoop, but stop short of the grace-period cleanup so
      // `inspect()` still returns the stream.
      await vi.advanceTimersByTimeAsync(0)

      expect(mgr.inspect('a')!.status).toBe('aborted')
      expect(l.pausedResults).toHaveLength(1)
    })

    it('isolates listener errors — one throw does not block others', async () => {
      const thrower = new FakeListener('thrower:a')
      thrower.onDoneImpl = () => {
        throw new Error('listener bug')
      }
      const receiver = new FakeListener('receiver:a')

      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [thrower, receiver]
      })
      await mgr.onExecutionDone('a', 'provider-a::model-a')

      // Both listeners received onDone despite thrower throwing
      expect(thrower.doneResults).toHaveLength(1)
      expect(receiver.doneResults).toHaveLength(1)
    })

    it('waits for terminal persistence before notifying renderer listeners', async () => {
      let releasePersistence!: () => void
      const persistence = new FakeListener('persistence:a', 'persistence')
      persistence.onDoneImpl = () =>
        new Promise<void>((resolve) => {
          releasePersistence = resolve
        })
      const renderer = new FakeListener('wc:a')

      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [renderer, persistence],
        isPersistentConversation: true
      })
      const terminal = mgr.onExecutionDone('a', 'provider-a::model-a')

      await Promise.resolve()
      expect(persistence.doneResults).toHaveLength(1)
      expect(renderer.doneResults).toHaveLength(0)
      expect(conversationCompletedEvents).toEqual([])
      expect(mgr.hasLiveStream('a')).toBe(false)
      expect(mgr.hasTerminalPersistenceInFlight('a')).toBe(true)
      expect(mgr.hasUnsettledTopicWork('a')).toBe(true)

      releasePersistence()
      await terminal
      expect(renderer.doneResults).toHaveLength(1)
      expect(mgr.hasTerminalPersistenceInFlight('a')).toBe(false)
      expect(mgr.hasUnsettledTopicWork('a')).toBe(false)
    })

    it('keeps the terminal dispatch in flight until every cleanup listener settles', async () => {
      let releaseB!: () => void
      const a = new FakeListener('cleanup-a:a', 'cleanup')
      const aDone = new Promise<void>((resolve) => {
        a.onDoneImpl = () => resolve()
      })
      const b = new FakeListener('cleanup-b:a', 'cleanup')
      b.onDoneImpl = () =>
        new Promise<void>((resolve) => {
          releaseB = resolve
        })
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [a, b],
        isPersistentConversation: true
      })

      const terminal = mgr.onExecutionDone('a', 'provider-a::model-a')
      await aDone

      let settled = false
      const settledPromise = mgr.whenTerminalDispatchSettled('a').then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(b.doneResults).toHaveLength(1)
      expect(settled).toBe(false)
      expect(mgr.hasUnsettledTopicWork('a')).toBe(true)
      expect(conversationCompletedEvents).toEqual([])

      await vi.waitFor(() => expect(releaseB).toBeTypeOf('function'))
      releaseB()
      await settledPromise
      await terminal
      expect(mgr.hasUnsettledTopicWork('a')).toBe(false)
      expect(conversationCompletedEvents).toEqual([
        { topicId: 'a', turnId: expect.stringMatching(/^\d+:\d+$/), completedAt: expect.any(Number) }
      ])
    })

    it('settles the terminal dispatch only after every execution of a multi-model topic has dispatched', async () => {
      const topicId = 'multi-terminal'
      const first = 'provider-a::model-a'
      const last = 'provider-b::model-b'
      let releaseFirst!: () => void
      const cleanup = new FakeListener('cleanup:multi-terminal', 'cleanup')
      cleanup.onDoneImpl = (result) => {
        if (result.modelId !== first) return
        return new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
      }
      mgr.send({
        topicId,
        models: [
          { modelId: first, request: req(topicId) },
          { modelId: last, request: req(topicId) }
        ],
        listeners: [cleanup],
        isPersistentConversation: true
      })

      // The first execution's dispatch is parked on its cleanup listener while the last one ends the topic.
      const firstTerminal = mgr.onExecutionDone(topicId, first)
      await vi.advanceTimersByTimeAsync(0)
      await mgr.onExecutionDone(topicId, last)
      expect(conversationCompletedEvents).toHaveLength(1)

      let settled = false
      const settledPromise = mgr.whenTerminalDispatchSettled(topicId).then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)

      releaseFirst()
      await settledPromise
      await firstTerminal
      expect(conversationCompletedEvents).toHaveLength(1)

      startSingle(mgr, { topicId, modelId: last, request: req(topicId), listeners: [], isPersistentConversation: true })
      await mgr.onExecutionDone(topicId, last)
      expect(conversationCompletedEvents[1]).not.toHaveProperty('completedTaskCount')
    })

    it('waits for every model persistence before reporting conversation success', async () => {
      let release!: () => void
      const persistence = new FakeListener('persistence:multi', 'persistence')
      persistence.onDoneImpl = async (result) => {
        if (result.modelId !== 'p::first') return
        await new Promise<void>((resolve) => {
          release = resolve
        })
        throw new TerminalPersistenceError('first model write failed')
      }
      mgr.send({
        topicId: 'multi-persistence',
        models: [
          { modelId: 'p::first', request: req('multi-persistence') },
          { modelId: 'p::last', request: req('multi-persistence') }
        ],
        listeners: [persistence],
        isPersistentConversation: true
      })
      const first = mgr.onExecutionDone('multi-persistence', 'p::first')
      await vi.advanceTimersByTimeAsync(0)
      await mgr.onExecutionDone('multi-persistence', 'p::last')
      expect(conversationCompletedEvents).toEqual([])
      release()
      await first
      expect(conversationCompletedEvents).toEqual([])
    })

    it.each([true, false])(
      'does not announce all-complete when one model is cancelled (cancel first: %s)',
      async (cancelFirst) => {
        const abortController = new AbortController()
        mgr.send({
          topicId: 'partly-cancelled',
          models: [
            { modelId: 'p::cancelled', request: req('partly-cancelled'), abortController },
            { modelId: 'p::completed', request: req('partly-cancelled') }
          ],
          listeners: [],
          isPersistentConversation: true
        })
        if (!cancelFirst) await mgr.onExecutionDone('partly-cancelled', 'p::completed')
        abortController.abort('user-stop')
        await vi.advanceTimersByTimeAsync(0)
        if (cancelFirst) await mgr.onExecutionDone('partly-cancelled', 'p::completed')
        expect(conversationCompletedEvents).toEqual([])
      }
    )

    it('keeps the previous turn terminal lifecycle when a follow-up is admitted after the dispatch settles', async () => {
      let releaseB!: () => void
      const a = new FakeListener('cleanup-a:a', 'cleanup')
      const aDone = new Promise<void>((resolve) => {
        a.onDoneImpl = () => resolve()
      })
      const b = new FakeListener('cleanup-b:a', 'cleanup')
      b.onDoneImpl = () =>
        new Promise<void>((resolve) => {
          releaseB = resolve
        })
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [a, b],
        isPersistentConversation: true
      })
      const previousTurnId = (sharedCacheStore.get('topic.stream.statuses.a') as { turnId: string }).turnId

      const terminal = mgr.onExecutionDone('a', 'provider-a::model-a')
      await aDone

      const next = new FakeListener('wc:next:a')
      const followUp = mgr
        .whenTerminalDispatchSettled('a')
        .then(() =>
          startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [next] })
        )
      await vi.waitFor(() => expect(releaseB).toBeTypeOf('function'))
      releaseB()
      await followUp
      await terminal

      expect(conversationCompletedEvents).toEqual([
        { topicId: 'a', turnId: previousTurnId, completedAt: expect.any(Number) }
      ])
      expect(fakeCacheService.setShared.mock.calls.map(([, value]) => value)).toContainEqual(
        expect.objectContaining({ status: 'done', turnId: previousTurnId })
      )
      expect(mgr.inspect('a')).toMatchObject({ status: 'pending', listenerIds: expect.arrayContaining([next.id]) })
    })

    it('dispatch() admits a renderer follow-up only after the previous terminal dispatch settles', async () => {
      ;(mgr as unknown as { markReconciled(): void }).markReconciled()
      let releaseB!: () => void
      const a = new FakeListener('cleanup-a:a', 'cleanup')
      const aDone = new Promise<void>((resolve) => {
        a.onDoneImpl = () => resolve()
      })
      const b = new FakeListener('cleanup-b:a', 'cleanup')
      b.onDoneImpl = () =>
        new Promise<void>((resolve) => {
          releaseB = resolve
        })
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [a, b],
        isPersistentConversation: true
      })
      const previousTurnId = (sharedCacheStore.get('topic.stream.statuses.a') as { turnId: string }).turnId

      const terminal = mgr.onExecutionDone('a', 'provider-a::model-a')
      await aDone

      const next = new FakeListener('wc:next:a')
      mockDispatchStreamRequest.mockImplementationOnce(async () => {
        startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [next] })
        return { mode: 'started' }
      })
      const followUp = mgr.dispatch(next, { trigger: 'submit-message', topicId: 'a' } as never)
      await vi.advanceTimersByTimeAsync(0)
      expect(mockDispatchStreamRequest).not.toHaveBeenCalled()
      expect(conversationCompletedEvents).toEqual([])

      await vi.waitFor(() => expect(releaseB).toBeTypeOf('function'))
      releaseB()
      await expect(followUp).resolves.toEqual({ mode: 'started' })
      await terminal

      expect(conversationCompletedEvents).toEqual([
        { topicId: 'a', turnId: previousTurnId, completedAt: expect.any(Number) }
      ])
      expect(fakeCacheService.setShared.mock.calls.map(([, value]) => value)).toContainEqual(
        expect.objectContaining({ status: 'done', turnId: previousTurnId })
      )
      expect(mgr.inspect('a')).toMatchObject({ status: 'pending', listenerIds: expect.arrayContaining([next.id]) })
    })

    it('suppresses the original terminal notification after persistence surfaced an error', async () => {
      const persistence = new FakeListener('persistence:a', 'persistence')
      persistence.onDoneImpl = () => {
        throw new TerminalPersistenceError('write failed')
      }
      const renderer = new FakeListener('wc:a')

      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [renderer, persistence]
      })
      await mgr.onExecutionDone('a', 'provider-a::model-a')

      expect(persistence.doneResults).toHaveLength(1)
      expect(renderer.doneResults).toHaveLength(0)
      expect(mgr.hasTerminalPersistenceInFlight('a')).toBe(false)
    })

    it('flushes trace spans for completed chat topics', async () => {
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a'), new TraceFlushListener('a')]
      })

      await mgr.onExecutionDone('a', 'provider-a::model-a')

      expect(mockSaveSpans).toHaveBeenCalledWith('a')
    })

    it('flushes trace spans for completed agent-session topics', async () => {
      startSingle(mgr, {
        topicId: 'agent-session:session-1',
        modelId: 'provider-a::model-a',
        request: req('agent-session:session-1'),
        listeners: [new FakeListener('l:a'), new TraceFlushListener('agent-session:session-1')]
      })

      await mgr.onExecutionDone('agent-session:session-1', 'provider-a::model-a')

      expect(mockSaveSpans).toHaveBeenCalledWith('agent-session:session-1')
    })

    it('keeps an agent-session stream alive when the runtime will continue', async () => {
      mockWillContinueTopic.mockReturnValue(true)
      const topicId = 'agent-session:session-1'
      const listener = new FakeListener(`l:${topicId}`)
      startSingle(mgr, {
        topicId,
        modelId: 'provider-a::model-a',
        request: req(topicId),
        listeners: [listener]
      })

      await mgr.onExecutionDone(topicId, 'provider-a::model-a')

      expect(listener.doneResults).toHaveLength(1)
      expect(listener.doneResults[0].isTopicDone).toBe(false)
      expect(mgr.inspect(topicId)).toBeDefined()
    })

    it('suspends an unadmitted runtime turn without terminalizing its internal listeners', async () => {
      mockWillContinueTopic.mockReturnValue(true)
      const topicId = 'agent-session:session-1'
      const feed = controlledStream()
      mockStreamText.mockResolvedValueOnce(feed.stream)
      const renderer = new FakeListener(`wc:1:${topicId}`)
      const persistence = new FakeListener(`persistence:agents-db:${topicId}:model`)
      const runtime = new FakeListener(`agent-runtime:session-1`)
      startSingle(mgr, {
        topicId,
        modelId: 'provider-a::model-a',
        request: req(topicId),
        listeners: [renderer, persistence, runtime]
      })
      await vi.waitFor(() => expect(mockStreamText).toHaveBeenCalled())

      const suspended = mgr.suspendUnadmittedRuntimeTurn(topicId)
      feed.close()
      await suspended

      expect(renderer.doneResults).toHaveLength(1)
      expect(renderer.doneResults[0].isTopicDone).toBe(false)
      expect(persistence.doneResults).toEqual([])
      expect(runtime.doneResults).toEqual([])
    })

    it('drains the captured reply through persistence without waiting for its replacement', async () => {
      const topicId = 'agent-session:drain'
      const firstFeed = controlledStream()
      const secondFeed = controlledStream()
      const writing = Promise.withResolvers<void>()
      const committed = Promise.withResolvers<void>()
      const saved: string[] = []
      const listener = new FakeListener(`persistence:${topicId}`, 'persistence')
      listener.onDoneImpl = async (result) => {
        writing.resolve()
        await committed.promise
        saved.push(result.finalMessage!.id)
      }
      mockStreamText.mockResolvedValueOnce(firstFeed.stream).mockResolvedValueOnce(secondFeed.stream)
      startSingle(mgr, {
        topicId,
        modelId: 'provider-a::model-a',
        request: { ...req(topicId), messageId: 'reply-A' },
        listeners: [listener]
      })
      let drained = false
      const draining = mgr.drainRuntimeReply(topicId, 'reply-A').then(() => {
        drained = true
      })
      firstFeed.enqueue({ type: 'start', messageId: 'reply-A' })
      firstFeed.enqueue({ type: 'text-start', id: 'p1' })
      firstFeed.enqueue(chunk('Persisted before drain'))
      firstFeed.enqueue({ type: 'text-end', id: 'p1' })
      firstFeed.close()
      await writing.promise
      expect(drained).toBe(false)
      mgr.startRuntimeTurn({
        topicId,
        modelId: 'provider-a::model-a',
        request: { ...req(topicId), messageId: 'reply-B' },
        listeners: []
      })
      committed.resolve()
      await draining
      expect(saved).toEqual(['reply-A'])
      expect(mgr.inspect(topicId)?.status).not.toBe('done')
      const drainingB = mgr.drainRuntimeReply(topicId, 'reply-B')
      secondFeed.close()
      await drainingB
    })

    it('does not let trace flush failure block terminal completion', async () => {
      mockSaveSpans.mockRejectedValueOnce(new Error('trace write failed'))
      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener, new TraceFlushListener('a')]
      })

      await expect(mgr.onExecutionDone('a', 'provider-a::model-a')).resolves.toBeUndefined()

      expect(listener.doneResults).toHaveLength(1)
      expect(mgr.inspect('a')?.status).toBe('done')
    })
  })

  // ── onExecutionError ────────────────────────────────────────────

  describe('onExecutionError', () => {
    it('broadcasts error and sets stream status', async () => {
      const l = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [l]
      })

      await mgr.onExecutionError('a', 'provider-a::model-a', error('fail'))

      expect(mgr.inspect('a')!.status).toBe('error')
      expect(l.errorResults).toHaveLength(1)
      expect(l.errorResults[0]).toMatchObject({ status: 'error', error: error('fail') })
    })

    it('uses the anchor message id when execution errors before receiving chunks', async () => {
      const l = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: { ...req('a'), messageId: 'assistant-1' },
        listeners: [l]
      })

      await mgr.onExecutionError('a', 'provider-a::model-a', error('fail'))

      expect(l.errorResults[0].finalMessage?.id).toBe('assistant-1')
      expect(mgr.inspect('a')!.executions[0].finalMessage?.id).toBe('assistant-1')
    })
  })

  describe('unsuccessful conversation outcomes', () => {
    it.each(['reason', 'abort-error', 'real-error'] as const)(
      'settles a startup rejection after Stop without hiding genuine errors: %s',
      async (kind) => {
        const outcomes: ConversationUnsuccessfulEvent[] = []
        mgr.onConversationUnsuccessful((event) => outcomes.push(event))
        mockStreamText.mockImplementationOnce(
          (request) =>
            new Promise((_, reject) => {
              const signal = (request.requestOptions as { signal: AbortSignal }).signal
              signal.addEventListener(
                'abort',
                () =>
                  reject(
                    kind === 'reason'
                      ? signal.reason
                      : kind === 'abort-error'
                        ? new DOMException('OCR cancelled', 'AbortError')
                        : new Error('Storage unavailable')
                  ),
                { once: true }
              )
            })
        )
        startSingle(mgr, {
          topicId: 'a',
          modelId: 'provider-a::model-a',
          request: req('a'),
          listeners: [],
          isPersistentConversation: true
        })
        mgr.abort('a', 'user-requested')
        await vi.waitFor(() => expect(outcomes).toHaveLength(1))
        expect(outcomes[0].status).toBe(kind === 'real-error' ? 'failed' : 'cancelled')
        expect(conversationCompletedEvents).toEqual([])
      }
    )

    it.each([
      ['user-requested', 'cancelled'],
      ['remote-cancel', 'cancelled'],
      ['no-subscribers', 'interrupted'],
      ['agent-policy-update-failed', 'interrupted']
    ] as const)('classifies settled abort %s', async (reason, status) => {
      const outcomes: ConversationUnsuccessfulEvent[] = []
      mgr.onConversationUnsuccessful((event) => outcomes.push(event))
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [],
        isPersistentConversation: true
      })
      mgr.abort('a', reason)
      await mgr.onExecutionPaused('a', 'provider-a::model-a')
      expect(outcomes[0]).toMatchObject({ topicId: 'a', status, finishedAt: expect.any(Number) })
      expect(conversationCompletedEvents).toEqual([])
    })

    it('emits a sibling failure without waiting for a still-running model', async () => {
      const outcomes: ConversationUnsuccessfulEvent[] = []
      mgr.onConversationUnsuccessful((event) => outcomes.push(event))
      mgr.send({
        topicId: 'a',
        isPersistentConversation: true,
        listeners: [],
        models: [
          { modelId: 'provider-a::model-a', request: req('a') },
          { modelId: 'provider-b::model-b', request: req('a') }
        ]
      })
      await mgr.onExecutionError('a', 'provider-a::model-a', error('403 用户额度不足'))
      expect(outcomes).toHaveLength(1)
      expect(outcomes[0]).toMatchObject({ status: 'failed', errorSummary: expect.stringContaining('用户额度不足') })
      expect(mgr.hasLiveStream('a')).toBe(true)
      await mgr.onExecutionDone('a', 'provider-b::model-b')
      expect(conversationCompletedEvents).toEqual([])
    })

    it.each([false, true])('leaves scheduled outcomes to their durable owner: persistent=%s', async (persistent) => {
      const outcomes: ConversationUnsuccessfulEvent[] = []
      mgr.onConversationUnsuccessful((event) => outcomes.push(event))
      const owner = Object.assign(new FakeListener('job-owner'), { ownsTaskResult: true })
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [owner],
        isPersistentConversation: persistent
      })
      mgr.removeListener('a', owner.id)
      await mgr.onExecutionError('a', 'provider-a::model-a', error('quota exceeded'))
      expect(outcomes).toEqual([])
    })

    it('leaves successful scheduled outcomes to their owner after listener removal', async () => {
      const owner = Object.assign(new FakeListener('job-owner'), { ownsTaskResult: true })
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [owner],
        isPersistentConversation: true
      })
      mgr.removeListener('a', owner.id)
      await mgr.onExecutionDone('a', 'provider-a::model-a')
      expect(conversationCompletedEvents).toEqual([])
    })

    it('does not publish failures for temporary model checks', async () => {
      const outcomes: ConversationUnsuccessfulEvent[] = []
      mgr.onConversationUnsuccessful((event) => outcomes.push(event))
      startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [] })
      await mgr.onExecutionError('a', 'provider-a::model-a', error('quota exceeded'))
      expect(outcomes).toEqual([])
    })
  })

  // ── abort ───────────────────────────────────────────────────────

  describe('abort', () => {
    it('sets status and triggers AbortController signal', () => {
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })

      mgr.abort('a', 'user-stop')

      const snap = mgr.inspect('a')!
      expect(snap.status).toBe('aborted')
      expect(snap.executions[0].abortSignal.aborted).toBe(true)
    })

    it('does not affect non-streaming topics', async () => {
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })
      await mgr.onExecutionDone('a', 'provider-a::model-a')

      // Abort on a finished stream → no-op (status stays 'done')
      mgr.abort('a', 'late')
      expect(mgr.inspect('a')!.status).toBe('done')
    })

    it('cancels background work even after the visible stream has finished', async () => {
      vi.useRealTimers()
      const feed = controlledStream()
      mockStreamText.mockResolvedValueOnce(feed.stream)
      const topicId = 'agent-session:session-1'
      let backgroundRunning = true
      mockStopSession.mockImplementationOnce(async (_sessionId: string, reason: unknown) => {
        if (reason === 'user-requested') backgroundRunning = false
      })
      startSingle(mgr, {
        topicId,
        modelId: 'provider-a::model-a',
        request: req(topicId),
        listeners: []
      })
      feed.enqueue({ type: 'start' })
      feed.enqueue({ type: 'finish' })
      feed.close()
      await flushUntil(() => mgr.inspect(topicId)?.status === 'done')
      expect(mgr.inspect(topicId)?.status).toBe('done')

      await mgr.abortAndDrain(topicId, 'user-requested')

      expect(backgroundRunning).toBe(false)
      expect(mgr.hasUnsettledTopicWork(topicId)).toBe(false)
    })

    it('holds same-topic admission until paused persistence and runtime stop settle', async () => {
      vi.useRealTimers()
      const listener = new FakeListener('persistence:agent')
      let releasePersistence!: () => void
      listener.onPausedImpl = () =>
        new Promise<void>((resolve) => {
          releasePersistence = resolve
        })
      let releaseRuntimeClose!: () => void
      mockStopSession.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseRuntimeClose = resolve
          })
      )
      startSingle(mgr, {
        topicId: 'agent-session:session-1',
        modelId: 'provider-a::model-a',
        request: req('agent-session:session-1'),
        listeners: [listener]
      })

      const stopping = mgr.abortAndDrain('agent-session:session-1', 'user-requested')
      let nextTurnAdmitted = false
      const nextTurn = mgr.withDispatchLock('agent-session:session-1', async () => {
        nextTurnAdmitted = true
      })

      await flushUntil(() => listener.pausedResults.length === 1)
      expect(nextTurnAdmitted).toBe(false)

      releasePersistence()
      await flushUntil(() => mockStopSession.mock.calls.length === 1)
      expect(nextTurnAdmitted).toBe(false)

      releaseRuntimeClose()
      await expect(stopping).resolves.toBeUndefined()
      await expect(nextTurn).resolves.toBeUndefined()
      expect(nextTurnAdmitted).toBe(true)
    })

    it('checks cancellation preconditions under admission lock before touching a newer stream', async () => {
      const topicId = 'agent-session:session-1'
      let release!: () => void
      let execution = 'old'
      let admitted!: () => void
      const entered = new Promise<void>((resolve) => {
        admitted = resolve
      })
      const admission = mgr.withDispatchLock(topicId, async () => {
        await new Promise<void>((resolve) => {
          release = resolve
          admitted()
        })
        execution = 'new'
        startSingle(mgr, { topicId, modelId: 'provider-a::model-a', request: req(topicId), listeners: [] })
      })
      await entered
      const stopping = mgr.abortAndDrain(topicId, 'remote-cancel', () => {
        if (execution !== 'old') throw new Error('Execution changed')
      })
      const rejected = expect(stopping).rejects.toThrow('Execution changed')
      release()
      await admission
      await rejected
      expect(mgr.inspect(topicId)?.executions[0].abortSignal.aborted).toBe(false)
      expect(mockStopSession).not.toHaveBeenCalled()
    })

    it('drains an agent continuation launched during terminal handling before releasing admission', async () => {
      vi.useRealTimers()
      const continuationListener = new FakeListener('persistence:continuation', 'persistence')
      let releaseContinuationPersistence!: () => void
      continuationListener.onPausedImpl = () =>
        new Promise<void>((resolve) => {
          releaseContinuationPersistence = resolve
        })
      const runtimeListener = new FakeListener('agent-runtime:session-1')
      runtimeListener.onPausedImpl = () => {
        mgr.startRuntimeTurn({
          topicId: 'agent-session:session-1',
          modelId: 'provider-a::model-a',
          request: req('agent-session:session-1'),
          listeners: [continuationListener]
        })
      }
      startSingle(mgr, {
        topicId: 'agent-session:session-1',
        modelId: 'provider-a::model-a',
        request: req('agent-session:session-1'),
        listeners: [new FakeListener('persistence:initial', 'persistence'), runtimeListener]
      })

      const stopping = mgr.abortAndDrain('agent-session:session-1', 'user-requested')
      let nextTurnAdmitted = false
      const nextTurn = mgr.withDispatchLock('agent-session:session-1', async () => {
        nextTurnAdmitted = true
      })

      await flushUntil(() => mockStopSession.mock.calls.length === 1)
      await flushUntil(() => continuationListener.pausedResults.length === 1)
      expect(nextTurnAdmitted).toBe(false)

      releaseContinuationPersistence()
      await expect(stopping).resolves.toBeUndefined()
      await expect(nextTurn).resolves.toBeUndefined()
      expect(nextTurnAdmitted).toBe(true)
    })
  })

  // ── listener management ─────────────────────────────────────────
  // Listener upsert-by-id is exercised by `send (inject) > injects into
  // existing stream without calling streamText again`, which swaps listeners
  // with the same id and verifies only the new one receives chunks.

  describe('listener management', () => {
    it('removeListener prevents further delivery', () => {
      const l = new FakeListener('l:a')
      startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [l] })

      mgr.removeListener('a', 'l:a')
      mgr.onChunk('a', 'provider-a::model-a', chunk('x'))

      expect(l.chunks).toHaveLength(0)
    })
  })

  describe('deferred tool output lookup', () => {
    it.each([false, true])('hands off prepared output only after a successful save (failure: %s)', async (fail) => {
      const controller = controlledMessageSource()
      mockStreamText.mockResolvedValueOnce(controller.source)
      const topicId = 'prepared-tools'
      const gate = Promise.withResolvers<void>()
      const prepared: CherryUIMessage = {
        id: 'answer',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'Bash',
            toolCallId: 'call',
            state: 'output-available',
            input: {},
            output: 'Latest answer'.repeat(4096)
          }
        ]
      }
      const listener = new FakeListener('prepared-observer')
      const persistence = new PersistenceListener({
        topicId,
        prepareMessage: () => prepared,
        backend: {
          kind: 'sqlite',
          persistAssistant: async () => {
            await gate.promise
            if (fail) throw new Error('Write failed')
            return { messageId: 'answer' }
          }
        },
        onPersistFailed: (error) => mgr.broadcastTopicError(topicId, 'p::m', error)
      })
      startSingle(mgr, { topicId, modelId: 'p::m', request: req(topicId), listeners: [persistence, listener] })
      controller.enqueue({
        type: 'message',
        entries: [{ partId: 'body', pos: 1, payload: { type: 'text', text: 'Before preparation' } }]
      })
      controller.close()
      await vi.waitFor(() => expect(mgr.inspect(topicId)?.executions[0].finalMessage).toMatchObject(prepared))
      expect(mgr.getDeferredToolOutput(topicId, 'call')).toMatchObject({
        found: true,
        output: 'Latest answer'.repeat(4096)
      })
      gate.resolve()
      await vi.waitFor(() => expect(fail ? listener.errorResults : listener.doneResults).toHaveLength(1))
      expect(mgr.inspect(topicId)?.executions[0].finalMessage).toMatchObject(prepared)
      expect(mgr.getDeferredToolOutput(topicId, 'call')).toMatchObject(
        fail ? { found: true, output: 'Latest answer'.repeat(4096) } : { found: false }
      )
    })

    it('reads large native outputs from the current message and respects replacement and removal', async () => {
      const controller = controlledMessageSource()
      mockStreamText.mockResolvedValueOnce(controller.source)
      const topicId = 'native-tools'
      const listener = new FakeListener('native-tools')
      startSingle(mgr, { topicId, modelId: 'p::m', request: req(topicId), listeners: [listener] })
      const output = {
        content: [
          { type: 'text', text: 'x'.repeat(64 * 1024) },
          { type: 'image', data: 'base64', mimeType: 'image/png' }
        ]
      }
      const tool = {
        type: 'dynamic-tool' as const,
        toolCallId: 'call',
        toolName: 'Bash',
        state: 'output-available' as const,
        input: {},
        output
      }
      controller.enqueue({ type: 'message', entries: [{ partId: 'tool-part', pos: 1, payload: tool }] })
      await vi.waitFor(() => expect(mgr.getDeferredToolOutput(topicId, 'call')).toMatchObject({ found: true, output }))
      controller.enqueue({
        type: 'message',
        entries: [{ partId: 'tool-part', pos: 1, payload: { ...tool, output: 'replacement' } }]
      })
      await vi.waitFor(() =>
        expect(mgr.getDeferredToolOutput(topicId, 'call')).toMatchObject({ found: true, output: 'replacement' })
      )
      controller.enqueue({ type: 'message', entries: [] })
      await vi.waitFor(() => expect(mgr.getDeferredToolOutput(topicId, 'call')).toMatchObject({ found: false }))
      controller.close()
      await vi.waitFor(() => expect(listener.doneResults).toHaveLength(1))
    })

    it('retains the latest accepted value for both inline and deferred results', () => {
      const topicId = 'agent-session:session-1'
      startSingle(mgr, {
        topicId,
        modelId: 'provider-a::model-a',
        request: { ...req(topicId), messageId: 'assistant-1' },
        listeners: [new FakeListener('l:a')]
      })
      const large = { content: 'x'.repeat(64 * 1024) }
      mgr.onChunk(topicId, 'provider-a::model-a', {
        type: 'tool-output-available',
        toolCallId: 'call-large',
        output: large
      })
      mgr.onChunk(topicId, 'provider-a::model-a', {
        type: 'tool-output-available',
        toolCallId: 'call-small',
        output: { content: 'tiny' }
      })

      expect(mgr.getDeferredToolOutput(topicId, 'call-large')).toMatchObject({ found: true, output: large })
      expect(mgr.getDeferredToolOutput(topicId, 'call-small')).toMatchObject({
        found: true,
        output: { content: 'tiny' }
      })
      expect(mgr.getDeferredToolOutput(topicId, 'missing')).toMatchObject({ found: false })
      mgr.onChunk(topicId, 'provider-a::model-a', {
        type: 'tool-output-error',
        toolCallId: 'call-large',
        errorText: 'Latest result failed'
      })
      expect(mgr.getDeferredToolOutput(topicId, 'call-large')).toEqual({ found: false })
      expect(mgr.getDeferredToolOutput(topicId, 'call-small')).toMatchObject({
        found: true,
        output: { content: 'tiny' }
      })
    })

    it('retains every uncommitted output until durable handoff', () => {
      const topicId = 'agent-session:session-1'
      const cappedMgr = createManager()
      startSingle(cappedMgr, {
        topicId,
        modelId: 'provider-a::model-a',
        request: { ...req(topicId), messageId: 'assistant-1' },
        listeners: [new FakeListener('l:a')]
      })
      const large = (tag: string) => ({ content: tag.repeat(64 * 1024) })
      for (const tag of ['a', 'b', 'c']) {
        cappedMgr.onChunk(topicId, 'provider-a::model-a', {
          type: 'tool-output-available',
          toolCallId: `call-${tag}`,
          output: large(tag)
        })
      }

      expect(cappedMgr.getDeferredToolOutput(topicId, 'call-a')).toMatchObject({ found: true, output: large('a') })
      expect(cappedMgr.getDeferredToolOutput(topicId, 'call-b')).toMatchObject({ found: true, output: large('b') })
      expect(cappedMgr.getDeferredToolOutput(topicId, 'call-c')).toMatchObject({ found: true, output: large('c') })
    })
  })

  // ── grace period ────────────────────────────────────────────────

  describe('grace period', () => {
    it('attach returns compact replay chunks', () => {
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })
      mgr.onChunk('a', 'provider-a::model-a', { type: 'text-start', id: 'p1' })
      mgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: 'hel' })
      mgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: 'lo' })
      mgr.onChunk('a', 'provider-a::model-a', { type: 'text-end', id: 'p1' })

      const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() }
      // `attach` is the public IPC-facing method; tests pass a minimal
      // WebContents-shaped stub.
      const response = mgr.attach(sender as unknown as Electron.WebContents, { topicId: 'a' })
      const attemptId = mgr.inspect('a')?.executions[0].attemptId

      expect(response).toEqual({
        status: 'attached',
        replayThrough: { [attemptId!]: 4 },
        replayFrom: { [attemptId!]: 1 },
        bufferedChunks: [
          {
            topicId: 'a',
            executionId: 'provider-a::model-a',
            attemptId,
            sequence: 1,
            chunk: { type: 'text-start', id: 'p1' }
          },
          {
            topicId: 'a',
            executionId: 'provider-a::model-a',
            attemptId,
            sequence: 3,
            firstSequence: 2,
            chunk: { type: 'text-delta', id: 'p1', delta: 'hello' }
          },
          {
            topicId: 'a',
            executionId: 'provider-a::model-a',
            attemptId,
            sequence: 4,
            chunk: { type: 'text-end', id: 'p1' }
          }
        ]
      })
    })

    it('reports the start of retained source coverage after evicting a merged or split prefix', () => {
      const ringMgr = createManager({ maxBufferChunks: 2, maxDeltaBytes: 4 })
      const {
        executions: [{ attemptId }]
      } = startSingle(ringMgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })
      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'text-start', id: 'p1' })
      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: 'ab' })
      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: 'cd' })
      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: 'ef' })
      const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() }
      const attach = () => ringMgr.attach(sender as unknown as Electron.WebContents, { topicId: 'a' })
      expect(attach()).toMatchObject({ replayFrom: { [attemptId]: 2 }, replayThrough: { [attemptId]: 4 } })
      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: 'ghijklmnopqr' })
      expect(attach()).toMatchObject({ replayFrom: { [attemptId]: 5 }, replayThrough: { [attemptId]: 5 } })
    })

    it('cuts replay between coalesced deltas without dropping output for an existing consumer', () => {
      const sent: StreamChunkPayload[] = []
      const sender = {
        id: 1,
        isDestroyed: () => false,
        send: (_channel: string, event: string, payload: StreamChunkPayload) => {
          if (event === 'ai.stream.chunk') sent.push(payload)
        }
      }
      const wc = sender as unknown as Electron.WebContents
      const {
        executions: [{ attemptId }]
      } = startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new WebContentsListener(wc, 'a')]
      })
      mgr.onChunk('a', 'provider-a::model-a', { type: 'text-start', id: 'p1' })
      mgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: 'hel' })
      mgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: 'lo' })
      const first = mgr.attach(wc, { topicId: 'a' })
      mgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: 'hello' })
      const second = mgr.attach(wc, { topicId: 'a' })
      mgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: '!' })
      vi.advanceTimersByTime(16)

      expect(first).toMatchObject({ status: 'attached', replayThrough: { [attemptId]: 3 } })
      expect(second).toMatchObject({ status: 'attached', replayThrough: { [attemptId]: 4 } })
      expect(sent.map(({ sequence, chunk }) => ({ sequence, chunk }))).toEqual([
        { sequence: 1, chunk: { type: 'text-start', id: 'p1' } },
        { sequence: 3, chunk: { type: 'text-delta', id: 'p1', delta: 'hello' } },
        { sequence: 4, chunk: { type: 'text-delta', id: 'p1', delta: 'hello' } },
        { sequence: 5, chunk: { type: 'text-delta', id: 'p1', delta: '!' } }
      ])
    })

    it('ring buffer merges a same-part delta flood on ingest instead of evicting its opener', () => {
      // Regression: a long reasoning/text turn used to overflow the ring with
      // raw deltas, evicting the part's start chunk and leaving a replay that
      // `readUIMessageStream` rejects. Merged on ingest, the flood occupies a
      // single entry and nothing is dropped.
      const ringMgr = createManager({ maxBufferChunks: 3 })
      startSingle(ringMgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })

      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'text-start', id: 'p' })
      for (let i = 0; i < 5; i++) {
        ringMgr.onChunk('a', 'provider-a::model-a', {
          type: 'text-delta',
          id: 'p',
          delta: String(i)
        })
      }

      const snap = ringMgr.inspect('a')!
      expect(snap.executions[0].bufferedChunkCount).toBe(2)
      expect(snap.executions[0].droppedChunks).toBe(0)

      const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() }
      const response = ringMgr.attach(sender as unknown as Electron.WebContents, { topicId: 'a' })
      expect(response.status).toBe('attached')
      if (response.status !== 'attached') throw new Error(`Expected attached, got ${response.status}`)
      expect(response.bufferedChunks.map(({ chunk }) => chunk.type)).toEqual(['text-start', 'text-delta'])
      expect(response.bufferedChunks[1].chunk).toMatchObject({ delta: '01234' })
    })

    it('per-execution ring buffer drops oldest chunk on overflow and tracks droppedChunks', () => {
      // Configure the cap via constructor rather than mutating runtime state;
      // this is the same surface the lifecycle container / future config
      // pipeline would use in production.
      const ringMgr = createManager({ maxBufferChunks: 3 })
      startSingle(ringMgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })

      // Distinct part ids so nothing merges and the ring genuinely overflows.
      for (let i = 0; i < 5; i++) {
        ringMgr.onChunk('a', 'provider-a::model-a', {
          type: 'text-delta',
          id: `p${i}`,
          delta: String(i)
        })
      }

      const snap = ringMgr.inspect('a')!
      expect(snap.executions[0].bufferedChunkCount).toBe(3)
      expect(snap.executions[0].droppedChunks).toBe(2)

      // Behavioural check: a late listener replays exactly the three chunks
      // that survived the ring's eviction (the last three deltas).
      const late = new FakeListener('late:a')
      ringMgr.addListener('a', late)
      expect(late.chunks.map((c: any) => c.delta)).toEqual(['2', '3', '4'])

      // Ordinary overflow without a pending approval remains attachable, and
      // the replay stays protocol-coherent: each surviving orphaned delta gets
      // its evicted start synthesized back.
      const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() }
      const response = ringMgr.attach(sender as unknown as Electron.WebContents, { topicId: 'a' })
      expect(response.status).toBe('attached')
      if (response.status !== 'attached') throw new Error(`Expected attached, got ${response.status}`)
      expect(response.bufferedChunks.map(({ chunk }) => chunk.type)).toEqual([
        'text-start',
        'text-delta',
        'text-start',
        'text-delta',
        'text-start',
        'text-delta'
      ])
    })

    it('replays a post-eviction buffer that the real readUIMessageStream accepts', async () => {
      // Regression for "replay has gaps due to buffer overflow": when the ring
      // evicts a part's opening chunk, the attach replay must still parse
      // through AI SDK's actual stream processor — no missing-part errors, and
      // the surviving reasoning run forms a single coherent part instead of
      // the fragmented per-delta parts users saw after cold-start reattach.
      const ringMgr = createManager({ maxBufferChunks: 4 })
      startSingle(ringMgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })

      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'reasoning-start', id: 'r1' })
      for (const delta of ['thinking ', 'in ', 'pieces']) {
        ringMgr.onChunk('a', 'provider-a::model-a', { type: 'reasoning-delta', id: 'r1', delta })
      }
      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'reasoning-end', id: 'r1' })
      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'text-start', id: 'p1' })
      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'text-delta', id: 'p1', delta: 'answer' })

      // The final push overflowed the ring and evicted `reasoning-start`.
      const snap = ringMgr.inspect('a')!
      expect(snap.executions[0].droppedChunks).toBe(1)

      const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() }
      const response = ringMgr.attach(sender as unknown as Electron.WebContents, { topicId: 'a' })
      expect(response.status).toBe('attached')
      if (response.status !== 'attached') throw new Error(`Expected attached, got ${response.status}`)

      const errors: unknown[] = []
      const stream = new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const { chunk } of response.bufferedChunks) controller.enqueue(chunk)
          controller.close()
        }
      })
      let message: CherryUIMessage | undefined
      for await (const snapshot of readUIMessageStream<CherryUIMessage>({
        stream,
        terminateOnError: false,
        onError: (err) => errors.push(err)
      })) {
        message = snapshot
      }

      expect(errors).toEqual([])
      expect(message?.parts).toEqual([
        { type: 'reasoning', text: 'thinking in pieces', state: 'done' },
        { type: 'text', text: 'answer', state: 'streaming' }
      ])
    })

    it('splits one oversized delta at maxDeltaBytes so long content evicts instead of accreting', () => {
      const ringMgr = createManager({ maxBufferChunks: 2, maxDeltaBytes: 4 })
      startSingle(ringMgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })

      ringMgr.onChunk('a', 'provider-a::model-a', { type: 'text-start', id: 'p' })
      ringMgr.onChunk('a', 'provider-a::model-a', {
        type: 'text-delta',
        id: 'p',
        delta: 'abcdefghijkl'
      })

      const snap = ringMgr.inspect('a')!
      expect(snap.executions[0].bufferedChunkCount).toBe(2)
      expect(snap.executions[0].droppedChunks).toBe(2)

      const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() }
      const response = ringMgr.attach(sender as unknown as Electron.WebContents, { topicId: 'a' })
      expect(response.status).toBe('attached')
      if (response.status !== 'attached') throw new Error(`Expected attached, got ${response.status}`)
      // Attach preserves the same ceiling instead of reassembling the retained
      // segments into one large string.
      expect(response.bufferedChunks.map(({ chunk }) => chunk.type)).toEqual(['text-start', 'text-delta', 'text-delta'])
      expect(response.bufferedChunks.slice(1).map(({ chunk }) => ('delta' in chunk ? chunk.delta : undefined))).toEqual(
        ['efgh', 'ijkl']
      )
    })

    it('attaches when the surviving ring contains a complete pending approval', () => {
      const approvalMgr = createManager({ maxBufferChunks: 3 })
      startSingle(approvalMgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })

      for (let i = 0; i < 5; i++) {
        approvalMgr.onChunk('a', 'provider-a::model-a', {
          type: 'text-delta',
          id: 'p',
          delta: String(i)
        })
      }
      approvalMgr.onChunk('a', 'provider-a::model-a', {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'search',
        input: { query: 'Cherry Studio' }
      })
      approvalMgr.onChunk('a', 'provider-a::model-a', {
        type: 'tool-approval-request',
        approvalId: 'approval-1',
        toolCallId: 'call-1'
      })

      const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() }
      const response = approvalMgr.attach(sender as unknown as Electron.WebContents, { topicId: 'a' })

      expect(response.status).toBe('attached')
      if (response.status !== 'attached') throw new Error(`Expected attached, got ${response.status}`)
      // The delta flood merged into one entry on ingest (nothing evicted), and
      // the replay synthesizes the never-sent text-start for the orphaned run.
      expect(response.bufferedChunks.map(({ chunk }) => chunk.type)).toEqual([
        'text-start',
        'text-delta',
        'tool-input-available',
        'tool-approval-request'
      ])
      expect(response.bufferedChunks[1].chunk).toMatchObject({ delta: '01234' })
    })

    it('pauses ring eviction while an approval is pending and resumes once it resolves', () => {
      const approvalMgr = createManager({ maxBufferChunks: 3 })
      startSingle(approvalMgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })

      approvalMgr.onChunk('a', 'provider-a::model-a', {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'search',
        input: { query: 'Cherry Studio' }
      })
      for (let i = 0; i < 2; i++) {
        approvalMgr.onChunk('a', 'provider-a::model-a', {
          type: 'text-delta',
          id: 'p',
          delta: String(i)
        })
      }
      approvalMgr.onChunk('a', 'provider-a::model-a', {
        type: 'tool-approval-request',
        approvalId: 'approval-1',
        toolCallId: 'call-1'
      })
      // Over the cap while pending: nothing may be evicted, so the tool input
      // needed to render and act on the approval stays replayable.
      approvalMgr.onChunk('a', 'provider-a::model-a', {
        type: 'text-delta',
        id: 'p2',
        delta: 'sibling'
      })

      const snap = approvalMgr.inspect('a')!
      // The two same-part deltas merge into one entry on ingest.
      expect(snap.executions[0].bufferedChunkCount).toBe(4)
      expect(snap.executions[0].droppedChunks).toBe(0)

      const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() }
      const response = approvalMgr.attach(sender as unknown as Electron.WebContents, { topicId: 'a' })

      expect(response.status).toBe('attached')
      if (response.status !== 'attached') throw new Error(`Expected attached, got ${response.status}`)
      expect(response.bufferedChunks.map(({ chunk }) => chunk.type)).toEqual([
        'tool-input-available',
        'text-start',
        'text-delta',
        'tool-approval-request',
        'text-start',
        'text-delta'
      ])
      expect(response.bufferedChunks[0].chunk).toMatchObject({ toolCallId: 'call-1' })

      // The approval response clears the pending set before the eviction
      // check runs, so this same chunk resumes ordinary ring behaviour.
      approvalMgr.onChunk('a', 'provider-a::model-a', {
        type: 'tool-output-available',
        toolCallId: 'call-1',
        output: { ok: true }
      })

      const after = approvalMgr.inspect('a')!
      expect(after.executions[0].bufferedChunkCount).toBe(4)
      expect(after.executions[0].droppedChunks).toBe(1)
    })

    it('stream remains accessible during grace period', async () => {
      const l = new FakeListener('l:a')
      startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [l] })
      await mgr.onExecutionDone('a', 'provider-a::model-a')

      // During grace period: execution has completed but stream state is
      // still in memory — a reconnect can still attach and catch up.
      const snap = mgr.inspect('a')
      expect(snap?.status).toBe('done')
      const added = mgr.addListener('a', new FakeListener('late:a'))
      expect(added).toBe(true)
    })

    it('stream is cleaned up after grace period expires', async () => {
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l:a')]
      })
      await mgr.onExecutionDone('a', 'provider-a::model-a')

      // Advance past grace period (default 30s)
      vi.advanceTimersByTime(31_000)

      // Stream should be gone — addListener returns false
      const late = new FakeListener('late:a')
      expect(mgr.addListener('a', late)).toBe(false)
    })
  })

  // ── steer chaining ──────────────────────────────────────────────
  // Chat mirrors the agent runtime: a busy submit is persisted and enqueued here; the running turn
  // yields (`hasPendingSteer` → stop condition) and `onExecutionDone` chains a `steer-continuation`
  // dispatch that answers it. No second loop, no idle flicker, FIFO drain.

  describe('steer chaining', () => {
    // Flush the queueMicrotask-deferred continuation (and its awaited dispatch) under fake timers.
    const flush = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve()
    }
    const steerReq = (topicId: string, userMessageId: string) => ({
      trigger: 'steer-continuation',
      topicId,
      userMessageId,
      fastMode: false
    })

    it('rebroadcasts awaiting-approval anchors when a live stream pauses and resumes for tool approval', () => {
      // No status transition happens on a mid-stream permission pause, so the shared-cache entry must
      // be refreshed by the approval bookkeeping itself for cross-window consumers (session list badge).
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('wc:1')]
      })
      // Promote first so the approval request lands mid-stream (no status edge left to broadcast).
      mgr.onChunk('a', 'provider-a::model-a', chunk('x'))

      mgr.onChunk('a', 'provider-a::model-a', {
        type: 'tool-approval-request',
        toolCallId: 'tc-1'
      } as unknown as UIMessageChunk)
      const paused = sharedCacheStore.get('topic.stream.statuses.a') as any
      expect(paused?.status).toBe('streaming')
      expect(paused?.awaitingApprovalAnchors).toHaveLength(1)

      expect(mgr.resolveToolApproval('a', 'tc-1', 'approval-1', true)).toBe(true)
      const approved = sharedCacheStore.get('topic.stream.statuses.a') as any
      expect(approved?.status).toBe('streaming')
      expect(approved?.awaitingApprovalAnchors).toHaveLength(0)
      expect(mgr.resolveToolApproval('a', 'tc-1', 'approval-1', true)).toBe(false)

      mgr.onChunk('a', 'provider-a::model-a', {
        type: 'tool-output-available',
        toolCallId: 'tc-1'
      } as unknown as UIMessageChunk)
      const resumed = sharedCacheStore.get('topic.stream.statuses.a') as any
      expect(resumed?.status).toBe('streaming')
      expect(resumed?.awaitingApprovalAnchors).toHaveLength(0)
    })

    it('notifies alive listeners via onApprovalResolved and isolates listener exceptions', () => {
      const broken = new FakeListener('remote:broken')
      broken.onApprovalResolved = () => {
        throw new Error('listener boom')
      }
      const healthy = new FakeListener('remote:healthy')
      const resolved = vi.fn()
      healthy.onApprovalResolved = resolved

      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [broken, healthy]
      })
      mgr.onChunk('a', 'provider-a::model-a', {
        type: 'tool-approval-request',
        toolCallId: 'tc-1',
        approvalId: 'approval-1'
      } as unknown as UIMessageChunk)

      expect(mgr.resolveToolApproval('a', 'tc-1', 'approval-1', true)).toBe(true)
      expect(resolved).toHaveBeenCalledExactlyOnceWith('approval-1', 'tc-1', true)
      const status = sharedCacheStore.get('topic.stream.statuses.a') as any
      expect(status?.awaitingApprovalAnchors).toHaveLength(0)
    })

    it('retires only the owning approval without a decision or input replay', async () => {
      const listener = new FakeListener('retirement')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'p::m',
        request: req('a'),
        listeners: [listener],
        isPersistentConversation: true
      })
      const stream = (mgr as any).activeStreams.get('a')
      const exec = stream.executions.get('p::m')
      for (const toolCallId of ['A', 'B']) {
        mgr.onChunk('a', 'p::m', { type: 'tool-input-available', toolCallId, toolName: 'Bash', input: {} })
        mgr.onChunk('a', 'p::m', { type: 'tool-approval-request', toolCallId, approvalId: toolCallId })
      }
      const owner = { anchorMessageId: exec.anchorMessageId, attemptId: exec.attemptId }
      const chunks = [...listener.chunks]
      expect(mgr.retireToolApproval('a', 'A', { ...owner, anchorMessageId: 'foreign' })).toBe(false)
      expect(mgr.retireToolApproval('a', 'A', { ...owner, attemptId: exec.attemptId + 1 })).toBe(false)
      expect(exec.pendingApprovalToolCallIds).toEqual(new Set(['A', 'B']))
      expect(mgr.retireToolApproval('a', 'A', owner)).toBe(true)
      expect(listener.chunks).toEqual(chunks)
      expect(exec.pendingApprovalToolCallIds).toEqual(new Set(['B']))
      expect((sharedCacheStore.get('topic.stream.statuses.a') as any).awaitingApprovalAnchors).toHaveLength(1)
      mgr.onChunk('a', 'p::m', { type: 'tool-approval-request', toolCallId: 'B', approvalId: 'B-second' })
      const beforeRetirement = [...listener.chunks]
      expect(mgr.retireToolApproval('a', 'B', owner)).toBe(true)
      expect(listener.chunks).toEqual(beforeRetirement)
      const spans = exec.runtimeTiming.snapshot().spans
      expect(spans.filter((span: any) => span.toolCallId === 'B')).toHaveLength(2)
      expect(
        spans.filter((span: any) => span.toolCallId === 'B').every((span: any) => span.completedAt !== undefined)
      ).toBe(true)
      const writesWhileLive = fakeCacheService.setShared.mock.calls.length
      mgr.onChunk('a', 'p::m', { type: 'tool-output-available', toolCallId: 'A', output: 'finished' })
      expect(listener.chunks.at(-1)).toEqual({
        type: 'tool-output-available',
        toolCallId: 'A',
        output: 'finished'
      })
      expect(exec.pendingApprovalToolCallIds.size).toBe(0)
      expect(exec.resolvedToolApprovals?.size ?? 0).toBe(0)
      expect(fakeCacheService.setShared.mock.calls.length).toBe(writesWhileLive)
      expect(mgr.retireToolApproval('a', 'A', owner)).toBe(false)
      expect(mgr.retireToolApproval('a', 'B', owner)).toBe(false)
      mgr.onChunk('a', 'p::m', { type: 'tool-approval-request', toolCallId: 'B', approvalId: 'B-third' })
      await mgr.onExecutionDone('a', 'p::m')
      expect(mgr.inspect('a')!.status).toBe('awaiting-approval')
      expect(mgr.retireToolApproval('a', 'B', owner)).toBe(true)
      expect(mgr.inspect('a')!.status).toBe('awaiting-approval')
      expect(exec.pendingApprovalToolCallIds.size).toBe(0)
      expect((sharedCacheStore.get('topic.stream.statuses.a') as any).awaitingApprovalAnchors).toEqual([])
      expect(exec.resolvedToolApprovals?.size ?? 0).toBe(0)
      expect(listener.chunks.slice(0, chunks.length)).toEqual(chunks)
      const writes = fakeCacheService.setShared.mock.calls.length
      expect(mgr.retireToolApproval('a', 'A', owner)).toBe(false)
      expect(mgr.retireToolApproval('a', 'B', owner)).toBe(false)
      expect(exec.pendingApprovalToolCallIds.size).toBe(0)
      expect(fakeCacheService.setShared.mock.calls.length).toBe(writes)
      expect(conversationCompletedEvents).toEqual([])
    })

    it('closes every approval span for the retired call and preserves sibling waits', () => {
      startSingle(mgr, { topicId: 'a', modelId: 'p::m', request: req('a'), listeners: [] })
      const exec = (mgr as any).activeStreams.get('a').executions.get('p::m')
      for (const [toolCallId, approvalId] of [
        ['A', 'A1'],
        ['A', 'A2'],
        ['B', 'B1']
      ])
        mgr.onChunk('a', 'p::m', { type: 'tool-approval-request', toolCallId, approvalId })
      expect(mgr.retireToolApproval('a', 'A')).toBe(true)
      const spans = exec.runtimeTiming.snapshot().spans
      expect(spans.filter((span: any) => span.toolCallId === 'A')).toHaveLength(2)
      for (const span of spans) {
        if (span.toolCallId === 'A') expect(span.completedAt).toEqual(expect.any(Number))
        else expect(span.completedAt).toBeUndefined()
      }
    })

    it('drops only the retired execution anchor when another execution awaits the same call id', () => {
      mgr.send({
        topicId: 'a',
        models: [
          { modelId: 'p::a', request: req('a') },
          { modelId: 'p::b', request: req('a') }
        ],
        listeners: []
      })
      const stream = (mgr as any).activeStreams.get('a')
      for (const modelId of ['p::a', 'p::b'] as const)
        mgr.onChunk('a', modelId, { type: 'tool-approval-request', toolCallId: 'shared-id', approvalId: modelId })
      const a = stream.executions.get('p::a')
      const b = stream.executions.get('p::b')
      expect(
        mgr.retireToolApproval('a', 'shared-id', { anchorMessageId: a.anchorMessageId, attemptId: a.attemptId })
      ).toBe(true)
      expect(a.pendingApprovalToolCallIds.size).toBe(0)
      expect(b.pendingApprovalToolCallIds).toEqual(new Set(['shared-id']))
      expect((sharedCacheStore.get('topic.stream.statuses.a') as any).awaitingApprovalAnchors).toEqual([
        expect.objectContaining({ anchorMessageId: b.anchorMessageId, attemptId: b.attemptId })
      ])
    })

    it('advances an approved live tool part so the next parallel approval can surface', async () => {
      const listener = new FakeListener('wc:1')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })
      const inputChunk = {
        type: 'tool-input-available',
        toolCallId: 'tc-1',
        toolName: 'screenshot',
        input: { format: 'jpeg' },
        providerExecuted: true,
        dynamic: true
      } as UIMessageChunk
      mgr.onChunk('a', 'provider-a::model-a', inputChunk)
      mgr.onChunk('a', 'provider-a::model-a', {
        type: 'tool-approval-request',
        approvalId: 'approval-1',
        toolCallId: 'tc-1'
      })

      expect(mgr.resolveToolApproval('a', 'tc-1', 'approval-1', true)).toBe(true)
      expect(listener.chunks.at(-1)).toEqual(inputChunk)

      const stream = new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const event of listener.chunks) controller.enqueue(event)
          controller.close()
        }
      })
      let message: CherryUIMessage | undefined
      for await (const snapshot of readUIMessageStream<CherryUIMessage>({ stream })) message = snapshot
      expect(message?.parts).toContainEqual(expect.objectContaining({ toolCallId: 'tc-1', state: 'input-available' }))
    })

    it('records a denied live tool approval as a terminal tool state', async () => {
      const listener = new FakeListener('wc:1')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })
      const inputChunk = {
        type: 'tool-input-available',
        toolCallId: 'tc-1',
        toolName: 'screenshot',
        input: { format: 'jpeg' },
        providerExecuted: true,
        dynamic: true
      } as UIMessageChunk
      mgr.onChunk('a', 'provider-a::model-a', inputChunk)
      mgr.onChunk('a', 'provider-a::model-a', {
        type: 'tool-approval-request',
        approvalId: 'approval-1',
        toolCallId: 'tc-1'
      })

      expect(mgr.resolveToolApproval('a', 'tc-1', 'approval-1', false)).toBe(true)
      expect(listener.chunks.at(-1)).toEqual({ type: 'tool-output-denied', toolCallId: 'tc-1' })

      const stream = new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const event of listener.chunks) controller.enqueue(event)
          controller.close()
        }
      })
      let message: CherryUIMessage | undefined
      for await (const snapshot of readUIMessageStream<CherryUIMessage>({ stream })) message = snapshot
      expect(message?.parts).toContainEqual(expect.objectContaining({ toolCallId: 'tc-1', state: 'output-denied' }))
    })

    it('drains a steer that lands right after a clean `done` settle (inter-turn race)', async () => {
      // The turn completed cleanly before the steer's enqueue landed, so no terminal hook fired to
      // chain it — `enqueuePendingSteer` must drain it itself.
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('wc:1')]
      })
      await mgr.onExecutionDone('a', 'provider-a::model-a')
      dispatchSpy.mockClear()

      mgr.enqueuePendingSteer('a', 'u1')
      expect(mgr.hasPendingSteer('a')).toBe(true)

      await flush()
      expect(dispatchSpy).toHaveBeenCalledTimes(1)
      expect(dispatchSpy).toHaveBeenCalledWith(expect.anything(), steerReq('a', 'u1'))
      expect(mgr.hasPendingSteer('a')).toBe(false)
    })

    it('a finished turn with a queued steer chains a continuation instead of finishing (no idle flicker)', async () => {
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      const listener = new FakeListener('l:a')
      startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [listener] })

      // Steer arrives while the turn is live → queued, not started.
      mgr.enqueuePendingSteer('a', 'u2')
      expect(dispatchSpy).not.toHaveBeenCalled()

      await mgr.onExecutionDone('a', 'provider-a::model-a')

      // The assistant bubble finalises but the topic stays busy (isTopicDone=false), and no
      // terminal `done` is broadcast to the status cache.
      expect(listener.doneResults).toHaveLength(1)
      expect(listener.doneResults[0].isTopicDone).toBe(false)
      expect((sharedCacheStore.get('topic.stream.statuses.a') as any)?.status).not.toBe('done')

      await flush()
      expect(dispatchSpy).toHaveBeenCalledWith(expect.anything(), steerReq('a', 'u2'))
    })

    it('drains multiple steers FIFO — only the head starts until the next turn finishes', async () => {
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('wc:1')]
      })
      // Both steers queued while the turn is live...
      mgr.enqueuePendingSteer('a', 'u1')
      mgr.enqueuePendingSteer('a', 'u2')
      expect(dispatchSpy).not.toHaveBeenCalled()

      // ...the turn finishes → only the head chains; the rest waits for the continuation to finish.
      await mgr.onExecutionDone('a', 'provider-a::model-a')
      await flush()
      expect(dispatchSpy).toHaveBeenCalledTimes(1)
      expect(dispatchSpy).toHaveBeenCalledWith(expect.anything(), steerReq('a', 'u1'))
      expect(mgr.hasPendingSteer('a')).toBe(true)
    })

    it('drops a queued steer when the turn is aborted instead of chaining onto it', async () => {
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      const listener = new FakeListener('l:a')
      startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [listener] })
      mgr.enqueuePendingSteer('a', 'u2')

      mgr.abort('a', 'user-requested')
      await mgr.onExecutionPaused('a', 'provider-a::model-a')

      await flush()
      expect(dispatchSpy).not.toHaveBeenCalled()
      expect(mgr.hasPendingSteer('a')).toBe(false)
    })

    // ── failure paths: queue-drop, no-chain-on-error, continuation-launch failure ──

    it('drops — does not chain — a steer that lands after an aborted settle (Stop race)', async () => {
      // The user pressed Stop; the steer's enqueue lands AFTER the abort settled. It must not start a
      // turn after Stop, nor sit queued for a later unrelated turn to chain — it's dropped (the
      // persisted row stays resendable).
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('wc:1')]
      })
      mgr.abort('a', 'user-requested')
      await mgr.onExecutionPaused('a', 'provider-a::model-a')

      mgr.enqueuePendingSteer('a', 'u1')

      await flush()
      expect(dispatchSpy).not.toHaveBeenCalled()
      expect(mgr.hasPendingSteer('a')).toBe(false)
    })

    it('drops a steer landing after abort() but before the loop settles, even after a prior clean turn', async () => {
      // Stop race after a prior clean turn: a new turn is live, the user presses Stop (`abort()` flips
      // the stream to 'aborted' synchronously), and the steer enqueue lands BEFORE `onExecutionPaused`
      // runs. The enqueue reads 'aborted' off the in-grace stream and drops — it must not drain off
      // the earlier turn's clean 'done'.
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)

      // 1) an earlier clean turn (settles to 'done')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l1')]
      })
      await mgr.onExecutionDone('a', 'provider-a::model-a')
      dispatchSpy.mockClear()

      // 2) a new live turn, 3) Stop (abort is synchronous), 4) steer lands before onExecutionPaused runs
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('l2')]
      })
      mgr.abort('a', 'user-requested')
      mgr.enqueuePendingSteer('a', 'u1')

      await flush()
      expect(dispatchSpy).not.toHaveBeenCalled()
      expect(mgr.hasPendingSteer('a')).toBe(false)
    })

    it('does not chain while an execution is awaiting approval', async () => {
      // A turn that ends `awaiting-approval` with a steer queued must NOT launch a continuation: the
      // user's Approve dispatches `continue-conversation`, which a live continuation would swallow.
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      const listener = new FakeListener('wc:1')
      startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [listener] })
      // Drive the execution into awaiting-approval, then complete it.
      mgr.onChunk('a', 'provider-a::model-a', { type: 'tool-approval-request' } as unknown as UIMessageChunk)
      mgr.enqueuePendingSteer('a', 'u1')
      await mgr.onExecutionDone('a', 'provider-a::model-a')

      await flush()
      expect(dispatchSpy).not.toHaveBeenCalled()
      expect(mgr.hasPendingSteer('a')).toBe(true) // still queued, waiting for the approval to resolve
    })

    it('answers a steer that lands in the chaining window instead of dropping it (variant A)', async () => {
      // A first steer is queued and the turn chains (status flips to 'done'); a SECOND steer lands in
      // that chaining window. The old shadow flag wasn't recorded on the chaining settle, so the late
      // steer read `undefined` and was dropped; now it reads 'done' off the in-grace stream and stays.
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('wc:1')]
      })
      mgr.enqueuePendingSteer('a', 's0') // queued while live
      await mgr.onExecutionDone('a', 'provider-a::model-a') // clean done + queued steer → chains
      mgr.enqueuePendingSteer('a', 's1') // lands in the chaining window

      await flush()
      expect(dispatchSpy).toHaveBeenCalled() // s0's continuation launched
      expect(mgr.hasPendingSteer('a')).toBe(true) // s1 retained for the next drain, not dropped
    })

    it('queues a steer that lands after the turn parked on approval, without launching (variant B)', async () => {
      // As above, but the steer lands AFTER the park (not before): it must still queue for the
      // post-approval continuation, not read a non-live status and drop.
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [new FakeListener('wc:1')]
      })
      mgr.onChunk('a', 'provider-a::model-a', { type: 'tool-approval-request' } as unknown as UIMessageChunk)
      await mgr.onExecutionDone('a', 'provider-a::model-a') // parks → 'awaiting-approval', no steer queued yet
      mgr.enqueuePendingSteer('a', 's1') // lands after the park

      await flush()
      expect(dispatchSpy).not.toHaveBeenCalled() // not launched while parked
      expect(mgr.hasPendingSteer('a')).toBe(true) // queued for the continuation Approve dispatches
    })

    it('never chains a steer onto a multi-model turn that resolved to error, in either settle order', async () => {
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      const twoModels = (topicId: string) => ({
        topicId,
        models: [
          { modelId: 'provider-a::model-a' as const, request: req(topicId) },
          { modelId: 'provider-b::model-b' as const, request: req(topicId) }
        ],
        listeners: [new FakeListener(`wc:${topicId}`)]
      })

      // topic 'a': error settles FIRST, the clean done LAST (the order that mis-recorded 'done' pre-fix).
      mgr.send(twoModels('a'))
      mgr.enqueuePendingSteer('a', 's-a')
      await mgr.onExecutionError('a', 'provider-a::model-a', error('boom'))
      await mgr.onExecutionDone('a', 'provider-b::model-b') // resolves topic to 'error'

      // topic 'b': clean done FIRST, error LAST.
      mgr.send(twoModels('b'))
      mgr.enqueuePendingSteer('b', 's-b')
      await mgr.onExecutionDone('b', 'provider-a::model-a') // topic still live (B streaming)
      await mgr.onExecutionError('b', 'provider-b::model-b', error('boom'))

      await flush()
      // Neither order chains onto an errored topic; both drop the queued steer (rows stay resendable).
      expect(dispatchSpy).not.toHaveBeenCalled()
      expect(mgr.hasPendingSteer('a')).toBe(false)
      expect(mgr.hasPendingSteer('b')).toBe(false)
    })

    it('writes a terminal error and notifies carried windows when the continuation fails to launch', async () => {
      const wc = new FakeListener('wc:1')
      startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [wc] })
      mgr.enqueuePendingSteer('a', 'u1') // queued while live

      vi.spyOn(mgr, 'dispatch').mockRejectedValue(new Error('steer row deleted'))
      await mgr.onExecutionDone('a', 'provider-a::model-a') // chains → startNextChatTurn → dispatch throws
      await flush()

      // Status cache dropped out of the live state (not stuck `streaming`/`pending`).
      expect((sharedCacheStore.get('topic.stream.statuses.a') as any)?.status).toBe('error')
      // The carried renderer window was told the turn errored.
      expect(wc.errorResults).toHaveLength(1)
      // Queue cleared, not stranded; no live stream left behind.
      expect(mgr.hasPendingSteer('a')).toBe(false)
      expect(mgr.hasLiveStream('a')).toBe(false)
    })

    // The single line that prevents the prior turn's PersistenceListener from being carried into the
    // continuation (and writing onto the OLD assistant row) is the renderer-listener filter — cover it.
    it('carries only renderer listeners into the continuation; persistence/trace are dropped', async () => {
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      const addSpy = vi.spyOn(mgr, 'addListener')
      const wc1 = new FakeListener('wc:1:a')
      const wc2 = new FakeListener('wc:2:a')
      const persist = new FakeListener('persistence:sqlite:a:provider-a::model-a')
      const trace = new FakeListener('trace:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [wc1, persist, trace, wc2]
      })
      mgr.enqueuePendingSteer('a', 'u1')
      await mgr.onExecutionDone('a', 'provider-a::model-a')
      await flush()

      // The continuation's dispatch subscriber is a renderer (wc) listener — never the prior turn's
      // persistence/trace listener (carrying that would write onto the old assistant row / re-flush).
      const [subscriber, sentReq] = dispatchSpy.mock.calls[0]
      expect(subscriber.id.startsWith('wc:')).toBe(true)
      expect(sentReq).toEqual(steerReq('a', 'u1'))
      // The other window is re-attached; persistence/trace listeners are not carried at all.
      const reattachedIds = addSpy.mock.calls.map(([, l]) => l.id)
      expect(reattachedIds).toContain('wc:2:a')
      expect(reattachedIds).not.toContain('persistence:sqlite:a:provider-a::model-a')
      expect(reattachedIds).not.toContain('trace:a')
    })

    it('falls back to the null listener when the finished turn had no renderer windows', async () => {
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      // Only a persistence listener (e.g. every window closed mid-turn) — nothing to carry.
      const persist = new FakeListener('persistence:sqlite:a:provider-a::model-a')
      startSingle(mgr, { topicId: 'a', modelId: 'provider-a::model-a', request: req('a'), listeners: [persist] })
      mgr.enqueuePendingSteer('a', 'u1')
      await mgr.onExecutionDone('a', 'provider-a::model-a')
      await flush()

      // The null sentinel (isAlive() === false) drives the windowless continuation, not the
      // persistence listener.
      const [subscriber] = dispatchSpy.mock.calls[0]
      expect(subscriber.isAlive()).toBe(false)
      expect(subscriber.id.startsWith('persistence:')).toBe(false)
    })
  })

  // ── steer chaining ──────────────────────────────────────────────
  // Chat mirrors the agent runtime: a busy submit is persisted and enqueued here; the running turn
  // yields (`hasPendingSteer` → stop condition) and `onExecutionDone` chains a `steer-continuation`
  // dispatch that answers it. No second loop, no idle flicker, FIFO drain.

  describe('steer chaining', () => {
    // Flush the queueMicrotask-deferred continuation (and its awaited dispatch) under fake timers.
    const flush = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve()
    }
    const steerReq = (topicId: string, userMessageId: string) => ({
      trigger: 'steer-continuation',
      topicId,
      userMessageId,
      fastMode: false
    })

    it('tracks the queue and starts a continuation immediately when the topic is idle', async () => {
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)

      expect(mgr.hasPendingSteer('a')).toBe(false)
      mgr.enqueuePendingSteer('a', 'u1', 'high', 'flex', true)
      expect(mgr.hasPendingSteer('a')).toBe(true)

      await flush()
      expect(dispatchSpy).toHaveBeenCalledTimes(1)
      expect(dispatchSpy).toHaveBeenCalledWith(expect.anything(), {
        ...steerReq('a', 'u1'),
        reasoningEffort: 'high',
        serviceTier: 'flex',
        fastMode: true
      })
      expect(mgr.hasPendingSteer('a')).toBe(false)
    })

    it('drains multiple steers FIFO — only the head starts until the next turn finishes', async () => {
      const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started' } as any)
      mgr.enqueuePendingSteer('a', 'u1')
      mgr.enqueuePendingSteer('a', 'u2')

      await flush()
      expect(dispatchSpy).toHaveBeenCalledTimes(1)
      expect(dispatchSpy).toHaveBeenCalledWith(expect.anything(), steerReq('a', 'u1'))
      expect(mgr.hasPendingSteer('a')).toBe(true)
    })

    // Agent sessions drive their own continuation (terminal listener → markTurnTerminal → startNextTurn),
    // so AiStreamManager doesn't dispatch here — it only KEEPS the stream alive (isTopicDone=false, no
    // terminal lifecycle) when `willContinueTopic` is true, so the runtime's next turn can carry the
    // renderer listeners. Without this the stream is evicted and the follow-up reaches no renderer.
    it('keeps an agent-session stream alive when the runtime will continue (no terminal lifecycle)', async () => {
      mockWillContinueTopic.mockReturnValue(true)
      const topicId = 'agent-session:s1'
      const listener = new FakeListener(`l:${topicId}`)
      startSingle(mgr, { topicId, modelId: 'provider-a::model-a', request: req(topicId), listeners: [listener] })

      await mgr.onExecutionDone(topicId, 'provider-a::model-a')

      // The bubble finalises but the topic stays busy and the terminal lifecycle is skipped (no idle
      // flicker), so the stream object survives for the runtime's follow-up turn to carry listeners.
      expect(listener.doneResults).toHaveLength(1)
      expect(listener.doneResults[0].isTopicDone).toBe(false)
      expect((sharedCacheStore.get(`topic.stream.statuses.${topicId}`) as any)?.status).not.toBe('done')
    })

    it('tears down an agent-session stream when the runtime will not continue', async () => {
      mockWillContinueTopic.mockReturnValue(false)
      const topicId = 'agent-session:s2'
      const listener = new FakeListener(`l:${topicId}`)
      startSingle(mgr, { topicId, modelId: 'provider-a::model-a', request: req(topicId), listeners: [listener] })

      await mgr.onExecutionDone(topicId, 'provider-a::model-a')

      expect(listener.doneResults[0].isTopicDone).toBe(true)
      expect(mgr.hasLiveStream(topicId)).toBe(false)
    })

    // The runtime's queued continuation could not launch (e.g. its drain re-check found the agent model
    // deleted) after this stream was kept alive by the chaining path above. A bare error broadcast would
    // leave the held stream in `activeStreams` with its status cache un-settled and still attachable —
    // `terminateHeldTopicStream` must error the subscribers, settle the status cache, and evict it.
    it('terminateHeldTopicStream settles and evicts a held agent-session stream whose continuation failed', async () => {
      mockWillContinueTopic.mockReturnValue(true)
      const topicId = 'agent-session:s3'
      const listener = new FakeListener(`l:${topicId}`)
      startSingle(mgr, { topicId, modelId: 'provider-a::model-a', request: req(topicId), listeners: [listener] })

      // Prior turn finished but the runtime will continue → stream kept alive, terminal lifecycle skipped,
      // so the status cache is NOT yet settled to a terminal state and the stream stays in activeStreams.
      await mgr.onExecutionDone(topicId, 'provider-a::model-a')
      expect(mgr.inspect(topicId)).toBeDefined()
      expect((sharedCacheStore.get(`topic.stream.statuses.${topicId}`) as any)?.status).not.toBe('error')

      mgr.terminateHeldTopicStream(topicId, 'provider-a::model-a', error('no model configured'))

      // Subscribers learn the topic errored, the cross-window status cache settles to 'error'…
      expect(listener.errorResults).toHaveLength(1)
      expect(listener.errorResults[0].isTopicDone).toBe(true)
      expect((sharedCacheStore.get(`topic.stream.statuses.${topicId}`) as any)?.status).toBe('error')

      // …and the terminal lifecycle's cleanup evicts the held stream so it's no longer attachable.
      await vi.runAllTimersAsync()
      expect(mgr.inspect(topicId)).toBeUndefined()
    })
  })

  // ── idle timeout terminal classification ────────────────────────
  // The idle-chunk timer (withIdleTimeout) aborts `exec.abortController`
  // directly, never going through `mgr.abort`, so on the clean stream exit
  // `exec.status` is still 'streaming'. The loop must promote it to 'aborted'
  // and settle as `paused` — NOT a success `done`. Locks the recently-fixed
  // mis-classification bug.

  describe('Agent startup deadline', () => {
    beforeEach(() => {
      vi.useRealTimers()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    })

    const agentRequest = (topicId = 'startup'): AiStreamRequest => ({
      ...req(topicId),
      runtime: { kind: 'agent-session', sessionId: 'session', turnId: 'turn' }
    })
    function feed(kind: AiStreamSource['kind'], stalledCancel = false) {
      let chunks!: ReadableStreamDefaultController<UIMessageChunk>
      let messages!: ReadableStreamDefaultController<MessageStreamEvent>
      const content = new Emitter<AgentPartChange>()
      const reconciled = new Emitter<readonly ExecutionPart[]>()
      let entries: readonly ExecutionPart[] = []
      const cancel = vi.fn<(reason?: unknown) => Promise<void>>(() =>
        stalledCancel ? new Promise<void>(() => {}) : Promise.resolve()
      )
      const source: AiStreamSource =
        kind === 'chunks'
          ? {
              kind,
              stream: new ReadableStream({
                start: (c) => {
                  chunks = c
                },
                cancel
              })
            }
          : {
              kind,
              onPart: content.event,
              onMessageReconciled: reconciled.event,
              readParts: () => entries,
              stream: new ReadableStream({
                start: (c) => {
                  messages = c
                },
                cancel
              })
            }
      return {
        source,
        cancel,
        chunk: (chunk: UIMessageChunk) =>
          kind === 'chunks'
            ? chunks.enqueue(chunk)
            : messages.enqueue({ type: 'control', chunk: chunk as AgentControlChunk }),
        part: (change: AgentPartChange) => content.fire(change),
        parts: (parts: CherryUIMessage['parts']) => {
          entries = parts.map((payload, pos) => ({
            partId: `part-${pos}`,
            pos,
            payload
          }))
          reconciled.fire(entries)
        },
        close: () => (kind === 'chunks' ? chunks.close() : messages.close()),
        error: (error: unknown) =>
          kind === 'chunks' ? chunks.error(error) : messages.enqueue({ type: 'error', error })
      }
    }
    function launch(source: AiStreamSource, request = agentRequest(), controller?: AbortController) {
      mockStreamText.mockResolvedValueOnce(source)
      const listener = new FakeListener('startup')
      startSingle(mgr, {
        topicId: request.conversation.topicId,
        modelId: 'p::m',
        request,
        listeners: [listener],
        abortController: controller,
        isPersistentConversation: true
      })
      return listener
    }
    function expectTimeout(listener: FakeListener) {
      expect(listener.errorResults).toHaveLength(1)
      expect(listener.errorResults[0].error).toMatchObject({ name: 'TimeoutError', i18nKey: 'request_timeout' })
      expect(listener.errorResults[0].error.message).toContain('90 seconds')
      expect(listener.pausedResults).toHaveLength(0)
      expect(listener.doneResults).toHaveLength(0)
    }

    it.each(['chunks', 'messages'] as const)('retires a zero-event %s deadline on upstream output', async (kind) => {
      const input = feed(kind)
      const controller = new AbortController()
      const listener = launch(input.source, agentRequest(), controller)
      await vi.advanceTimersByTimeAsync(89_000)
      mgr.notifyUpstreamOutput({ agentSessionId: 'session' })
      mgr.notifyUpstreamOutput({ agentSessionId: 'session' })
      await vi.advanceTimersByTimeAsync(2_000)
      expect(controller.signal.aborted).toBe(false)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.pausedResults).toHaveLength(0)
      input.close()
      await flushUntil(() => listener.doneResults.length === 1)
    })

    it('ignores upstream output from another Agent session', async () => {
      const input = feed('messages')
      const listener = launch(input.source)
      await vi.advanceTimersByTimeAsync(89_000)
      mgr.notifyUpstreamOutput({ agentSessionId: 'another-session' })
      await vi.advanceTimersByTimeAsync(1_000)
      await flushUntil(() => listener.errorResults.length === 1)
      expectTimeout(listener)
    })

    it('does not extend post-output idle on upstream output', async () => {
      const input = feed('chunks')
      const listener = launch(input.source)
      input.chunk({ type: 'text-start', id: 't' })
      input.chunk({ type: 'text-delta', id: 't', delta: 'alive' })
      await flushUntil(() => listener.chunks.length === 2)
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      mgr.notifyUpstreamOutput({ agentSessionId: 'session' })
      await vi.advanceTimersByTimeAsync(60 * 60_000 - 1)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.pausedResults).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await flushUntil(() => listener.pausedResults.length === 1)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.doneResults).toHaveLength(0)
    })

    it.each([req('startup'), { ...agentRequest(), requestOptions: { timeout: 100_000 } }])(
      'leaves an ungated execution unchanged (%j)',
      async (request) => {
        const input = feed('chunks')
        const listener = launch(input.source, request)
        await vi.advanceTimersByTimeAsync(89_000)
        expect(() => mgr.notifyUpstreamOutput({ agentSessionId: 'session' })).not.toThrow()
        await vi.advanceTimersByTimeAsync(2_000)
        expect(listener.errorResults).toHaveLength(0)
        expect(listener.pausedResults).toHaveLength(0)
        input.close()
        await flushUntil(() => listener.doneResults.length === 1)
        expect(listener.doneResults[0].isTopicDone).toBe(true)
      }
    )

    it.each(['answer-one', 'unmatched', undefined])(
      'routes upstream output by assistant identity with a session fallback (%s)',
      async (assistantMessageId) => {
        const first = feed('messages')
        const second = feed('messages')
        const other = feed('messages')
        const firstListener = launch(first.source, { ...agentRequest('first'), messageId: 'answer-one' })
        const secondListener = launch(second.source, { ...agentRequest('second'), messageId: 'answer-two' })
        const otherListener = launch(other.source, {
          ...agentRequest('other'),
          messageId: 'answer-one',
          runtime: { kind: 'agent-session', sessionId: 'other-session', turnId: 'turn' }
        })
        await vi.advanceTimersByTimeAsync(89_000)
        mgr.notifyUpstreamOutput({ agentSessionId: 'session', assistantMessageId })
        await vi.advanceTimersByTimeAsync(1_000)
        expect(firstListener.errorResults).toHaveLength(0)
        expect(firstListener.pausedResults).toHaveLength(0)
        if (assistantMessageId === 'answer-one') expectTimeout(secondListener)
        else {
          expect(secondListener.errorResults).toHaveLength(0)
          expect(secondListener.pausedResults).toHaveLength(0)
          second.close()
          await flushUntil(() => secondListener.doneResults.length === 1)
        }
        expectTimeout(otherListener)
        first.close()
        await flushUntil(() => firstListener.doneResults.length === 1)
      }
    )

    it.each(['chunks', 'messages'] as const)(
      'bounds zero-event %s sources even when cancellation stalls',
      async (kind) => {
        const input = feed(kind, true)
        const disposed = vi.spyOn(StartupDeadline.prototype, 'dispose')
        const listener = launch(input.source)
        await vi.advanceTimersByTimeAsync(90_000)
        await flushUntil(() => listener.errorResults.length === 1)
        expectTimeout(listener)
        expect(mockStreamText).toHaveBeenCalledTimes(1)
        expect(input.cancel).toHaveBeenCalledTimes(1)
        expect(disposed).toHaveBeenCalled()
        await mgr.onExecutionDone('startup', 'p::m')
        await mgr.onExecutionError('startup', 'p::m', error('late'))
        await mgr.onExecutionPaused('startup', 'p::m')
        expectTimeout(listener)
      }
    )

    it.each(['chunks', 'messages'] as const)('ignores administrative controls and empty %s output', async (kind) => {
      const input = feed(kind)
      const request = agentRequest()
      request.messages = [{ id: 'earlier', role: 'assistant', parts: [{ type: 'text', text: 'earlier output' }] }]
      const listener = launch(input.source, request)
      const controls: UIMessageChunk[] = [
        { type: 'start' },
        { type: 'start-step' },
        { type: 'message-metadata', messageMetadata: {} },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: '' },
        { type: 'text-end', id: 't' },
        { type: 'reasoning-start', id: 'r' },
        { type: 'reasoning-delta', id: 'r', delta: '' },
        { type: 'reasoning-end', id: 'r' },
        { type: 'tool-input-start', toolCallId: 'call', toolName: 'Read' },
        { type: 'tool-input-delta', toolCallId: 'call', inputTextDelta: '' },
        { type: 'data-status', data: { status: 'retrying' } },
        { type: 'file', mediaType: 'text/plain', url: '' },
        { type: 'source-url', sourceId: 's', url: '' },
        { type: 'source-document', sourceId: 'd', mediaType: 'text/plain', title: '' }
      ]
      for (const chunk of controls) input.chunk(chunk)
      if (kind === 'messages') {
        input.parts([])
        input.parts([
          { type: 'text', text: '' },
          { type: 'reasoning', text: '' },
          { type: 'dynamic-tool', toolName: 'Read', toolCallId: 'call', state: 'input-streaming' },
          { type: 'data-status', data: { status: 'retrying' } }
        ] as CherryUIMessage['parts'])
        input.parts([])
      }
      await flushUntil(() => listener.chunks.length >= controls.length)
      await vi.advanceTimersByTimeAsync(90_000)
      await flushUntil(() => listener.errorResults.length === 1)
      expectTimeout(listener)
    })

    it.each(['chunks', 'messages'] as const)(
      'keeps the 120-minute inter-item allowance after %s output at 89 seconds',
      async (kind) => {
        const input = feed(kind)
        const listener = launch(input.source)
        input.chunk({ type: 'start' })
        input.chunk({ type: 'text-start', id: 't' })
        await flushUntil(() => listener.chunks.length === 2)
        await vi.advanceTimersByTimeAsync(89_000)
        if (kind === 'chunks') input.chunk({ type: 'text-delta', id: 't', delta: ' ' })
        else input.parts([{ type: 'reasoning', text: 'thinking' }])
        await vi.advanceTimersByTimeAsync(1)
        await vi.advanceTimersByTimeAsync(30 * 60_000)
        expect(listener.errorResults).toHaveLength(0)
        expect(listener.pausedResults).toHaveLength(0)
        for (let i = 0; i < 3; i++) {
          input.chunk({ type: 'message-metadata', messageMetadata: {} })
          await vi.advanceTimersByTimeAsync(60 * 60_000)
        }
        expect(listener.errorResults).toHaveLength(0)
        expect(listener.pausedResults).toHaveLength(0)
        await vi.advanceTimersByTimeAsync(60 * 60_000)
        await flushUntil(() => listener.pausedResults.length === 1)
        expect(listener.errorResults).toHaveLength(0)
        expect(listener.doneResults).toHaveLength(0)
      }
    )

    it.each(['chunks', 'messages'] as const)(
      'counts tool-only %s progress and preserves approval idle handling',
      async (kind) => {
        const input = feed(kind)
        const listener = launch(input.source)
        if (kind === 'chunks') {
          input.chunk({ type: 'tool-input-available', toolCallId: 'call', toolName: 'Read', input: {} })
          input.chunk({ type: 'tool-approval-request', toolCallId: 'call', approvalId: 'approval' })
        } else {
          input.chunk({ type: 'tool-approval-request', toolCallId: 'call', approvalId: 'approval' })
          input.parts([
            {
              type: 'dynamic-tool',
              toolName: 'Read',
              toolCallId: 'call',
              state: 'approval-requested',
              input: {},
              approval: { id: 'approval' }
            }
          ])
        }
        await flushUntil(() => listener.chunks.some((chunk) => chunk.type === 'tool-approval-request'))
        await vi.advanceTimersByTimeAsync(91_000)
        expect(listener.errorResults).toHaveLength(0)
        expect(listener.pausedResults).toHaveLength(0)
        if (kind === 'chunks') input.chunk({ type: 'tool-output-available', toolCallId: 'call', output: '' })
        else
          input.parts([
            {
              type: 'dynamic-tool',
              toolName: 'Read',
              toolCallId: 'call',
              state: 'output-available',
              input: {},
              output: ''
            }
          ])
        await vi.advanceTimersByTimeAsync(1)
        await vi.advanceTimersByTimeAsync(120 * 60_000)
        await flushUntil(() => listener.pausedResults.length === 1)
        expect(listener.errorResults).toHaveLength(0)
      }
    )

    const approvalParts: CherryUIMessage['parts'] = [
      {
        type: 'dynamic-tool',
        toolName: 'Read',
        toolCallId: 'call',
        state: 'approval-requested',
        input: {},
        approval: { id: 'approval' }
      }
    ]
    const startupExecution = () =>
      (mgr as unknown as { activeStreams: Map<string, { executions: Map<string, StreamExecution> }> }).activeStreams
        .get('startup')!
        .executions.get('p::m')!

    it.each(['removed', 'state-changed'] as const)(
      'suspends for snapshot approvals and resumes the remaining budget when %s',
      async (settlement) => {
        const input = feed('messages')
        const listener = launch(input.source)
        await vi.advanceTimersByTimeAsync(30_000)
        input.parts(approvalParts)
        await vi.advanceTimersByTimeAsync(1)
        const exec = startupExecution()
        const timing = exec.runtimeTiming.snapshot()
        await vi.advanceTimersByTimeAsync(120_000)
        expect(listener.errorResults).toHaveLength(0)
        expect(listener.pausedResults).toHaveLength(0)
        expect(approvalRequestedEvents).toEqual([])
        expect(listener.chunks.filter((chunk) => chunk.type === 'tool-approval-request')).toEqual([])
        expect(exec.pendingApprovalToolCallIds?.size ?? 0).toBe(0)
        expect(exec.publishedApprovalIds?.size ?? 0).toBe(0)
        expect(exec.runtimeTiming.snapshot()).toEqual(timing)
        expect(mgr.inspect('startup')?.status).toBe('pending')
        input.parts(
          settlement === 'removed'
            ? []
            : [
                {
                  type: 'dynamic-tool',
                  toolName: 'Read',
                  toolCallId: 'call',
                  state: 'input-streaming',
                  input: undefined
                }
              ]
        )
        await vi.advanceTimersByTimeAsync(60_000 - 1)
        expect(listener.errorResults).toHaveLength(0)
        await vi.advanceTimersByTimeAsync(1)
        await flushUntil(() => listener.errorResults.length === 1)
        expectTimeout(listener)
      }
    )

    it('ends a snapshot-only approval turn without leaving an awaiting-approval anchor or timer', async () => {
      const input = feed('messages')
      const listener = launch(input.source)
      input.parts(approvalParts)
      await vi.advanceTimersByTimeAsync(100_000)
      const exec = startupExecution()
      expect(exec.pendingApprovalToolCallIds?.size ?? 0).toBe(0)
      input.close()
      await flushUntil(() => listener.doneResults.length === 1)
      expect(mgr.inspect('startup')?.status).toBe('done')
      expect(approvalRequestedEvents).toEqual([])
      await vi.advanceTimersByTimeAsync(120 * 60_000)
      expect(listener.doneResults).toHaveLength(1)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.pausedResults).toHaveLength(0)
    })

    it('publishes a real approval control once and never republishes it from snapshots', async () => {
      const input = feed('messages')
      const listener = launch(input.source)
      input.chunk({ type: 'tool-approval-request', toolCallId: 'call', approvalId: 'approval' })
      await flushUntil(() => approvalRequestedEvents.length === 1)
      const exec = startupExecution()
      input.parts(approvalParts)
      input.parts(approvalParts)
      await vi.advanceTimersByTimeAsync(100_000)
      expect(approvalRequestedEvents).toEqual([expect.objectContaining({ topicId: 'startup', approvalId: 'approval' })])
      expect(listener.chunks.filter((chunk) => chunk.type === 'tool-approval-request')).toHaveLength(1)
      expect(exec.pendingApprovalToolCallIds).toEqual(new Set(['call']))
      expect(exec.publishedApprovalIds).toEqual(new Set(['approval']))
      input.close()
      await flushUntil(() => listener.doneResults.length === 1)
      expect(mgr.inspect('startup')?.status).toBe('awaiting-approval')
    })

    it.each(['chunks', 'messages'] as const)(
      'allows successful empty %s completion and disposes startup',
      async (kind) => {
        const input = feed(kind)
        const listener = launch(input.source)
        input.close()
        await flushUntil(() => listener.doneResults.length === 1)
        await vi.advanceTimersByTimeAsync(100_000)
        expect(listener.errorResults).toHaveLength(0)
        expect(listener.pausedResults).toHaveLength(0)
        expect(listener.doneResults[0].status).toBe('success')
      }
    )

    it.each(['chunks', 'messages'] as const)('preserves user Stop before %s startup expiry', async (kind) => {
      const input = feed(kind)
      const controller = new AbortController()
      const listener = launch(input.source, agentRequest(), controller)
      await vi.advanceTimersByTimeAsync(20_000)
      mgr.abort('startup', 'user-requested')
      await flushUntil(() => listener.pausedResults.length === 1)
      await vi.advanceTimersByTimeAsync(100_000)
      expect(controller.signal.reason).toBe('user-requested')
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.doneResults).toHaveLength(0)
    })

    it.each<UIMessageChunk>([
      { type: 'reasoning-delta', id: 'r', delta: 'thought' },
      { type: 'tool-input-delta', toolCallId: 'call', inputTextDelta: '{' },
      { type: 'tool-input-available', toolCallId: 'call', toolName: 'Read', input: {} },
      { type: 'tool-input-error', toolCallId: 'call', toolName: 'Read', input: {}, errorText: 'invalid input' },
      { type: 'tool-output-available', toolCallId: 'call', output: '' },
      { type: 'tool-output-error', toolCallId: 'call', errorText: 'failed' },
      { type: 'tool-output-denied', toolCallId: 'call' },
      { type: 'file', mediaType: 'text/plain', url: 'data:text/plain,hello' },
      { type: 'source-url', sourceId: 's', url: 'https://example.com' },
      { type: 'source-document', sourceId: 'd', mediaType: 'text/plain', title: 'Document' }
    ])('disarms startup on meaningful control $type', async (chunk) => {
      const input = feed('messages')
      const listener = launch(input.source)
      await vi.advanceTimersByTimeAsync(89_000)
      input.chunk(chunk)
      await flushUntil(() => listener.chunks.length === 1)
      await vi.advanceTimersByTimeAsync(90_000)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.pausedResults).toHaveLength(0)
      input.close()
      await flushUntil(() => listener.doneResults.length === 1)
    })

    it.each<[CherryUIMessage['parts']]>(
      [
        [{ type: 'text', text: ' ' }],
        [{ type: 'dynamic-tool', toolName: 'Read', toolCallId: 'call', state: 'input-streaming', input: null }],
        [{ type: 'dynamic-tool', toolName: 'Read', toolCallId: 'call', state: 'input-available', input: {} }],
        [{ type: 'file', mediaType: 'text/plain', url: 'data:text/plain,hello' }],
        [{ type: 'source-url', sourceId: 's', url: 'https://example.com' }],
        [{ type: 'source-document', sourceId: 'd', mediaType: 'text/plain', title: 'Document' }]
      ].map((parts) => [parts] as [CherryUIMessage['parts']])
    )('disarms startup on authoritative output %j', async (parts) => {
      const input = feed('messages')
      const listener = launch(input.source)
      input.parts(parts)
      await vi.advanceTimersByTimeAsync(90_000)
      expect(listener.errorResults).toHaveLength(0)
      input.close()
      await flushUntil(() => listener.doneResults.length === 1)
    })

    it.each(['owned reason', 'AbortError'] as const)(
      'normalizes acquisition rejection with %s after expiry',
      async (shape) => {
        mockStreamText.mockImplementationOnce(
          (request) =>
            new Promise((_, reject) => {
              const signal = request.requestOptions!.signal!
              signal.addEventListener(
                'abort',
                () => reject(shape === 'owned reason' ? signal.reason : new DOMException('aborted', 'AbortError')),
                { once: true }
              )
            })
        )
        const listener = new FakeListener('rejected-acquisition')
        startSingle(mgr, { topicId: 'startup', modelId: 'p::m', request: agentRequest(), listeners: [listener] })
        await vi.advanceTimersByTimeAsync(90_000)
        await flushUntil(() => listener.errorResults.length === 1)
        expectTimeout(listener)
      }
    )

    it('preserves an unrelated setup TimeoutError without claiming startup provenance', async () => {
      mockStreamText.mockRejectedValueOnce(
        Object.assign(new Error('provider setup timed out'), { name: 'TimeoutError' })
      )
      const listener = new FakeListener('setup-error')
      startSingle(mgr, { topicId: 'startup', modelId: 'p::m', request: agentRequest(), listeners: [listener] })
      await flushUntil(() => listener.errorResults.length === 1)
      expect(listener.errorResults[0].error).toMatchObject({
        name: 'TimeoutError',
        message: 'provider setup timed out'
      })
      expect(listener.errorResults[0].error.i18nKey).toBeUndefined()
      await vi.advanceTimersByTimeAsync(90_000)
      expect(listener.errorResults).toHaveLength(1)
    })

    it('claims timeout before delayed persistence and publishes one terminal error projection', async () => {
      const input = feed('messages')
      mockStreamText.mockResolvedValueOnce(input.source)
      const persistence = Promise.withResolvers<void>()
      const listener = new FakeListener('terminal')
      const writer = new FakeListener('writer', 'persistence')
      writer.onErrorImpl = () => persistence.promise
      const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as Electron.WebContents
      let view = await mgr.attachProjection(sender, 'startup', 'timeout-sub', (update) => {
        if (view && update.type !== 'parts') view = applyMessageProjectionUpdate(view, update)!
      })
      startSingle(mgr, {
        topicId: 'startup',
        modelId: 'p::m',
        request: { ...agentRequest(), messageId: 'reply' },
        listeners: [writer, listener]
      })
      await vi.advanceTimersByTimeAsync(90_000)
      await flushUntil(() => writer.errorResults.length === 1)
      expect(listener.errorResults).toHaveLength(0)
      await mgr.onExecutionError('startup', 'p::m', error('late error'))
      await mgr.onExecutionDone('startup', 'p::m')
      await vi.advanceTimersByTimeAsync(0)
      persistence.resolve()
      await flushUntil(() => listener.errorResults.length === 1)
      expectTimeout(listener)
      expect(writer.errorResults).toHaveLength(1)
      expect(view).toMatchObject({ kind: 'topic', executions: [{ status: 'error' }] })
      expect(view?.messages[0].parts).toContainEqual(
        expect.objectContaining({
          type: 'data-error',
          data: expect.objectContaining({ name: 'TimeoutError', i18nKey: 'request_timeout' })
        })
      )
      mgr.detachProjection(sender, 'timeout-sub')
      sender.emit('destroyed')
    })

    it('leaves explicit Agent idle overrides unchanged', async () => {
      const input = feed('messages')
      const listener = launch(input.source, { ...agentRequest(), requestOptions: { timeout: 100_000 } })
      input.parts([
        {
          type: 'dynamic-tool',
          toolName: 'Read',
          toolCallId: 'call',
          state: 'approval-requested',
          input: {},
          approval: { id: 'approval' }
        }
      ])
      await vi.advanceTimersByTimeAsync(90_001)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.pausedResults).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(10_000)
      await flushUntil(() => listener.pausedResults.length === 1)
      expect(listener.errorResults).toHaveLength(0)
    })

    it.each(['chunks', 'messages', 'reject', 'never'] as const)(
      'bounds cancellation-ignoring acquisition and discards late %s settlement',
      async (settlement) => {
        const pending = Promise.withResolvers<AiStreamSource>()
        mockStreamText.mockImplementationOnce(() => pending.promise)
        const listener = new FakeListener('late')
        startSingle(mgr, { topicId: 'startup', modelId: 'p::m', request: agentRequest(), listeners: [listener] })
        await vi.advanceTimersByTimeAsync(90_000)
        await flushUntil(() => listener.errorResults.length === 1)
        expectTimeout(listener)
        if (settlement === 'chunks' || settlement === 'messages') {
          const late = feed(settlement)
          late.chunk({ type: 'text-delta', id: 'late', delta: 'must not publish' })
          pending.resolve(late.source)
          await flushUntil(() => late.cancel.mock.calls.length === 1)
          expect(late.cancel.mock.calls[0][0]).toMatchObject({ name: 'TimeoutError' })
        } else if (settlement === 'reject') pending.reject(new Error('late rejection'))
        await vi.advanceTimersByTimeAsync(0)
        expectTimeout(listener)
        expect(listener.chunks).toHaveLength(0)
        expect(mockStreamText).toHaveBeenCalledTimes(1)
      }
    )

    it('suspends for declared preparation, deduplicates phases, and resumes the remainder', async () => {
      const pending = Promise.withResolvers<AiStreamSource>()
      mockStreamText.mockImplementationOnce(() => pending.promise)
      const listener = new FakeListener('preparation')
      startSingle(mgr, { topicId: 'startup', modelId: 'p::m', request: agentRequest(), listeners: [listener] })
      const sink = mockStreamText.mock.calls[0][0].preparationSink!
      await vi.advanceTimersByTimeAsync(40_000)
      sink('connection', true)
      sink('connection', true)
      sink('compaction', true)
      await vi.advanceTimersByTimeAsync(150_000)
      sink('connection', false)
      sink('connection', false)
      await vi.advanceTimersByTimeAsync(100_000)
      expect(listener.errorResults).toHaveLength(0)
      sink('compaction', false)
      await vi.advanceTimersByTimeAsync(49_999)
      expect(listener.errorResults).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await flushUntil(() => listener.errorResults.length === 1)
      expectTimeout(listener)
      sink('connection', true)
      await vi.advanceTimersByTimeAsync(90_000)
      expectTimeout(listener)
    })

    it('expires a silent reply on the remaining budget after summary output during preparation', async () => {
      const input = feed('messages')
      const controller = new AbortController()
      const listener = launch(input.source, agentRequest(), controller)
      const sink = mockStreamText.mock.calls[0][0].preparationSink!
      await vi.advanceTimersByTimeAsync(40_000)
      sink('compaction', true)
      mgr.notifyUpstreamOutput({ agentSessionId: 'session' })
      await vi.advanceTimersByTimeAsync(100_000)
      expect(listener.errorResults).toHaveLength(0)
      expect(controller.signal.aborted).toBe(false)
      sink('compaction', false)
      await vi.advanceTimersByTimeAsync(49_999)
      expect(listener.errorResults).toHaveLength(0)
      expect(controller.signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expectTimeout(listener)
      expect(controller.signal.aborted).toBe(true)
      expect(controller.signal.reason).toMatchObject({ name: 'TimeoutError' })
      expect(listener.chunks).toHaveLength(0)
    })

    it('bounds aggregate preparation even when acquisition never settles', async () => {
      mockStreamText.mockImplementationOnce(async (request) => {
        request.preparationSink!('connection', true)
        return new Promise<AiStreamSource>(() => {})
      })
      const listener = new FakeListener('preparation-cap')
      startSingle(mgr, { topicId: 'startup', modelId: 'p::m', request: agentRequest(), listeners: [listener] })
      await vi.advanceTimersByTimeAsync(120 * 60_000 + 89_999)
      expect(listener.errorResults).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await flushUntil(() => listener.errorResults.length === 1)
      expectTimeout(listener)
    })

    it('isolates a stalled execution from its progressing sibling', async () => {
      const stalled = feed('messages')
      const progressing = feed('chunks')
      mockStreamText.mockResolvedValueOnce(stalled.source).mockResolvedValueOnce(progressing.source)
      const listener = new FakeListener('siblings')
      mgr.send({
        topicId: 'startup',
        models: [
          { modelId: 'p::stalled', request: agentRequest() },
          { modelId: 'p::progressing', request: agentRequest() }
        ],
        listeners: [listener]
      })
      progressing.chunk({ type: 'start' })
      progressing.chunk({ type: 'text-start', id: 't' })
      progressing.chunk({ type: 'text-delta', id: 't', delta: 'alive' })
      await flushUntil(() => listener.chunks.length === 3)
      await vi.advanceTimersByTimeAsync(90_000)
      await flushUntil(() => listener.errorResults.length === 1)
      expect(listener.errorResults[0]).toMatchObject({ modelId: 'p::stalled', isTopicDone: false })
      expect(mgr.inspect('startup')?.executions.find((e) => e.modelId === 'p::progressing')?.status).toBe('streaming')
      progressing.close()
      await flushUntil(() => listener.doneResults.length === 1)
      expect(listener.doneResults[0].modelId).toBe('p::progressing')
      expect(listener.pausedResults).toHaveLength(0)
    })

    it.each(['chunks', 'messages'] as const)(
      'retains a provider error chunk when cancellation follows before drain (%s)',
      async (kind) => {
        const input = feed(kind)
        const controller = new AbortController()
        const listener = launch(input.source, agentRequest(), controller)
        input.chunk({ type: 'error', errorText: 'provider refused the request' })
        await flushUntil(() => listener.chunks.length === 1)
        await vi.advanceTimersByTimeAsync(90_000)
        expect(controller.signal.aborted).toBe(false)
        controller.abort('native-cancel')
        await flushUntil(() => listener.errorResults.length === 1)
        expect(listener.errorResults[0].error.message).toBe('provider refused the request')
        expect(listener.pausedResults).toHaveLength(0)
        expect(listener.doneResults).toHaveLength(0)
      }
    )

    it.each(['chunks', 'messages'] as const)(
      'preserves a real %s error observed before a delayed drain and cancellation',
      async (kind) => {
        const input = feed(kind, true)
        const controller = new AbortController()
        const listener = launch(input.source, agentRequest(), controller)
        await vi.advanceTimersByTimeAsync(89_000)
        input.error(new Error('provider failure'))
        await vi.advanceTimersByTimeAsync(0)
        await vi.advanceTimersByTimeAsync(2000)
        expect(controller.signal.aborted).toBe(false)
        controller.abort(new DOMException('cancelled', 'AbortError'))
        await flushUntil(() => listener.errorResults.length === 1)
        expect(listener.errorResults[0].error.message).toBe('provider failure')
        expect(listener.errorResults[0].error.name).toBe('Error')
        expect(listener.pausedResults).toHaveLength(0)
      }
    )

    it('retires a messages deadline on live part-open/part-append without snapshots or controls', async () => {
      const input = feed('messages')
      const controller = new AbortController()
      const listener = launch(input.source, agentRequest(), controller)
      await vi.advanceTimersByTimeAsync(1_000)
      input.part({ type: 'part-open', partId: 'p1', kind: 'text', messageId: 'reply', pos: 0 })
      input.part({ type: 'part-append', partId: 'p1', text: 'working...' })
      await vi.advanceTimersByTimeAsync(90_000)
      expect(controller.signal.aborted).toBe(false)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.pausedResults).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(30 * 60_000 - 90_000)
      expect(controller.signal.aborted).toBe(false)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.pausedResults).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(90 * 60_000 - 1)
      expect(listener.pausedResults).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await flushUntil(() => listener.pausedResults.length === 1)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.doneResults).toHaveLength(0)
    })

    it('does not disarm startup on non-meaningful live part changes', async () => {
      const input = feed('messages')
      const listener = launch(input.source)
      await flushUntil(() => startupExecution().sourceKind === 'messages')
      const nonMeaningful: AgentPartChange[] = [
        { type: 'part-open', partId: 't1', kind: 'text', messageId: 'reply', pos: 0 },
        { type: 'part-open', partId: 'r1', kind: 'reasoning', messageId: 'reply', pos: 1 },
        { type: 'part-append', partId: 't1', text: '' },
        { type: 'part-finish', partId: 't1' },
        { type: 'part-correct', partId: 't1', part: { type: 'text', text: '' } },
        { type: 'part-correct', partId: 'r1', part: { type: 'reasoning', text: '' } },
        {
          type: 'part-add',
          partId: 'd1',
          archiveMessageId: 'reply',
          placement: { messageId: 'reply', pos: 2 },
          part: { type: 'data-clear', data: {} }
        },
        {
          type: 'part-put',
          partId: 'd1',
          archiveMessageId: 'reply',
          part: { type: 'data-clear', data: {} }
        },
        {
          type: 'part-add',
          partId: 'plan-removed',
          archiveMessageId: 'reply',
          placement: { messageId: 'reply', pos: 4 },
          part: {
            type: 'data-agent-plan',
            id: 'turn-1',
            data: { removed: true, entries: [{ content: 'step', status: 'pending' }] }
          }
        },
        {
          type: 'part-put',
          partId: 'plan-empty-object',
          archiveMessageId: 'reply',
          part: { type: 'data-agent-plan', id: 'turn-1', data: {} }
        },
        {
          type: 'part-put',
          partId: 'plan-empty-entries',
          archiveMessageId: 'reply',
          part: { type: 'data-agent-plan', id: 'turn-1', data: { entries: [] } }
        },
        {
          type: 'part-put',
          partId: 'plan-blank-entry',
          archiveMessageId: 'reply',
          part: {
            type: 'data-agent-plan',
            id: 'turn-1',
            data: { entries: [{ content: '   ', status: 'pending' }] }
          }
        },
        {
          type: 'part-put',
          partId: 'plan-blank-markdown',
          archiveMessageId: 'reply',
          part: { type: 'data-agent-plan', id: 'turn-1', data: { markdown: { content: '   ' } } }
        },
        {
          type: 'part-add',
          partId: 'tool-stream',
          archiveMessageId: 'reply',
          placement: { messageId: 'reply', pos: 3 },
          part: {
            type: 'dynamic-tool',
            toolName: 'Read',
            toolCallId: 'call-1',
            state: 'input-streaming',
            input: undefined
          }
        },
        {
          type: 'part-put',
          partId: 'tool-approval',
          archiveMessageId: 'reply',
          part: {
            type: 'dynamic-tool',
            toolName: 'Read',
            toolCallId: 'call-2',
            state: 'approval-requested',
            input: {},
            approval: { id: 'approval' }
          }
        }
      ]
      for (const change of nonMeaningful) input.part(change)
      await vi.advanceTimersByTimeAsync(90_000)
      await flushUntil(() => listener.errorResults.length === 1)
      expectTimeout(listener)
    })

    it.each<[string, AgentPartChange]>([
      ['part-correct text', { type: 'part-correct', partId: 't1', part: { type: 'text', text: ' ' } }],
      ['part-correct reasoning', { type: 'part-correct', partId: 'r1', part: { type: 'reasoning', text: 'thought' } }],
      [
        'part-add dynamic-tool input-available',
        {
          type: 'part-add',
          partId: 'tool-1',
          archiveMessageId: 'reply',
          placement: { messageId: 'reply', pos: 0 },
          part: { type: 'dynamic-tool', toolName: 'Read', toolCallId: 'call-1', state: 'input-available', input: {} }
        }
      ],
      [
        'part-put dynamic-tool output-available',
        {
          type: 'part-put',
          partId: 'tool-1',
          archiveMessageId: 'reply',
          part: {
            type: 'dynamic-tool',
            toolName: 'Read',
            toolCallId: 'call-1',
            state: 'output-available',
            input: {},
            output: ''
          }
        }
      ],
      [
        'part-add dynamic-tool input-streaming with input',
        {
          type: 'part-add',
          partId: 'tool-2',
          archiveMessageId: 'reply',
          placement: { messageId: 'reply', pos: 1 },
          part: { type: 'dynamic-tool', toolName: 'Read', toolCallId: 'call-2', state: 'input-streaming', input: null }
        }
      ],
      [
        'part-add file',
        {
          type: 'part-add',
          partId: 'f1',
          archiveMessageId: 'reply',
          placement: { messageId: 'reply', pos: 2 },
          part: { type: 'file', mediaType: 'text/plain', url: 'data:text/plain,hello' }
        }
      ],
      [
        'part-add source-url',
        {
          type: 'part-add',
          partId: 'su1',
          archiveMessageId: 'reply',
          placement: { messageId: 'reply', pos: 3 },
          part: { type: 'source-url', sourceId: 's', url: 'https://example.com' }
        }
      ],
      [
        'part-put source-document',
        {
          type: 'part-put',
          partId: 'sd1',
          archiveMessageId: 'reply',
          part: { type: 'source-document', sourceId: 'd', mediaType: 'text/plain', title: 'Document' }
        }
      ],
      [
        'part-add data-agent-plan entries',
        {
          type: 'part-add',
          partId: 'plan-entries',
          archiveMessageId: 'reply',
          placement: { messageId: 'reply', pos: 4 },
          part: {
            type: 'data-agent-plan',
            id: 'turn-1',
            data: { entries: [{ content: 'Inspect repo', status: 'in_progress' }] }
          }
        }
      ],
      [
        'part-put data-agent-plan markdown',
        {
          type: 'part-put',
          partId: 'plan-md',
          archiveMessageId: 'reply',
          part: {
            type: 'data-agent-plan',
            id: 'turn-1',
            data: { markdown: { content: '- Step 1' } }
          }
        }
      ],
      [
        'part-put with terminalPatch',
        {
          type: 'part-put',
          partId: 'tool-3',
          archiveMessageId: 'reply',
          part: {
            type: 'dynamic-tool',
            toolName: 'Read',
            toolCallId: 'call-3',
            state: 'output-available',
            input: {},
            output: 'ok'
          },
          terminalPatch: {
            type: 'part-tool-terminal',
            partId: 'tool-3',
            delta: { toolCallId: 'call-3', terminalId: 'term-1', drop: 0, append: 'ok', truncated: false }
          }
        }
      ]
    ])('disarms startup on meaningful live %s', async (_label, change) => {
      const input = feed('messages')
      const listener = launch(input.source)
      await flushUntil(() => startupExecution().sourceKind === 'messages')
      input.part(change)
      await vi.advanceTimersByTimeAsync(90_000)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.pausedResults).toHaveLength(0)
      input.close()
      await flushUntil(() => listener.doneResults.length === 1)
    })

    it('disarms startup on non-empty data-agent-plan snapshots and ignores empty or removed ones', async () => {
      const emptyInput = feed('messages')
      const emptyListener = launch(emptyInput.source)
      await flushUntil(() => startupExecution().sourceKind === 'messages')
      emptyInput.parts([
        {
          type: 'data-agent-plan',
          id: 'turn-1',
          data: { removed: true, entries: [{ content: 'hidden', status: 'pending' }] }
        },
        { type: 'data-agent-plan', id: 'turn-1', data: {} },
        { type: 'data-agent-plan', id: 'turn-1', data: { entries: [] } },
        { type: 'data-agent-plan', id: 'turn-1', data: { entries: [{ content: '  ', status: 'pending' }] } },
        { type: 'data-agent-plan', id: 'turn-1', data: { markdown: { content: '  ' } } }
      ])
      await vi.advanceTimersByTimeAsync(90_000)
      await flushUntil(() => emptyListener.errorResults.length === 1)
      expectTimeout(emptyListener)

      const liveInput = feed('messages')
      const liveListener = launch(liveInput.source)
      await flushUntil(() => startupExecution().sourceKind === 'messages')
      liveInput.parts([
        {
          type: 'data-agent-plan',
          id: 'turn-2',
          data: { entries: [{ content: 'Inspect repo', status: 'in_progress' }] }
        }
      ])
      await vi.advanceTimersByTimeAsync(90_000)
      expect(liveListener.errorResults).toHaveLength(0)
      expect(liveListener.pausedResults).toHaveLength(0)
      liveInput.close()
      await flushUntil(() => liveListener.doneResults.length === 1)
    })

    it('ignores live part-append and snapshot output during compaction preparation', async () => {
      const input = feed('messages')
      const controller = new AbortController()
      const listener = launch(input.source, agentRequest(), controller)
      await flushUntil(() => startupExecution().sourceKind === 'messages')
      const sink = mockStreamText.mock.calls[0][0].preparationSink!
      await vi.advanceTimersByTimeAsync(40_000)
      sink('compaction', true)
      input.part({ type: 'part-append', partId: 'p1', text: 'compaction summary' })
      input.parts([{ type: 'text', text: 'compaction summary' }])
      await vi.advanceTimersByTimeAsync(100_000)
      expect(listener.errorResults).toHaveLength(0)
      expect(controller.signal.aborted).toBe(false)
      sink('compaction', false)
      await vi.advanceTimersByTimeAsync(49_999)
      expect(listener.errorResults).toHaveLength(0)
      expect(controller.signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await flushUntil(() => listener.errorResults.length === 1)
      expectTimeout(listener)
    })

    it.each<[string, AgentPartChange]>([
      [
        'part-put output-available',
        {
          type: 'part-put',
          partId: 'tool',
          archiveMessageId: 'reply',
          part: {
            type: 'dynamic-tool',
            toolName: 'Read',
            toolCallId: 'call',
            state: 'output-available',
            input: {},
            output: 'ok'
          }
        }
      ],
      ['part-append text', { type: 'part-append', partId: 'p1', text: 'resumed' }]
    ])('disarms startup on live %s while suspended only by snapshot approval', async (_label, change) => {
      const input = feed('messages')
      const listener = launch(input.source)
      await vi.advanceTimersByTimeAsync(30_000)
      input.parts(approvalParts)
      await vi.advanceTimersByTimeAsync(1_000)
      const notifyOutput = vi.spyOn(startupExecution().startupDeadline!.deadline, 'notifyOutput')
      input.part(change)
      expect(notifyOutput).toHaveBeenCalledTimes(1)
      // Clear snapshot suspension so survival proves the live change disarmed the deadline.
      input.parts([])
      await vi.advanceTimersByTimeAsync(90_000)
      expect(listener.errorResults).toHaveLength(0)
      expect(listener.pausedResults).toHaveLength(0)
      input.close()
      await flushUntil(() => listener.doneResults.length === 1)
    })
  })

  describe('idle timeout', () => {
    it('keeps a default chat turn live past 30 minutes and pauses at 120 minutes without a parsed chunk', async () => {
      useWatchdogTimers()

      const controlled = controlledStream()
      let signal!: AbortSignal
      mockStreamText.mockImplementationOnce(async (request) => {
        signal = (request.requestOptions as { signal: AbortSignal }).signal
        signal.addEventListener('abort', () => controlled.close(), { once: true })
        return controlled.stream
      })

      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })
      controlled.enqueue({ type: 'start' })
      await flushUntil(() => listener.chunks.length >= 1)

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
      expect(signal.aborted).toBe(false)
      expect(mgr.inspect('a')!.status).not.toBe('aborted')
      expect(listener.pausedResults).toHaveLength(0)
      expect(listener.doneResults).toHaveLength(0)
      expect(listener.errorResults).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(90 * 60 * 1000 - 1)
      expect(signal.aborted).toBe(false)
      expect(mgr.inspect('a')!.status).not.toBe('aborted')
      expect(listener.pausedResults).toHaveLength(0)
      expect(listener.doneResults).toHaveLength(0)
      expect(listener.errorResults).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(1)
      await flushUntil(() => listener.pausedResults.length > 0)
      expect(signal.aborted).toBe(true)
      expect(signal.reason).toBeInstanceOf(DOMException)
      expect(signal.reason.name).toBe('TimeoutError')
      expect(signal.reason.message).toBe('Stream idle timeout exceeded')
      expect(listener.pausedResults).toHaveLength(1)
      expect(listener.pausedResults[0].status).toBe('paused')
      expect(listener.doneResults).toHaveLength(0)
      expect(listener.errorResults).toHaveLength(0)
      expect(mgr.inspect('a')!.status).toBe('aborted')
    })

    it('inherits the 120-minute chat idle bound for a prompt stream without an override', async () => {
      useWatchdogTimers()

      const controlled = controlledStream()
      let signal!: AbortSignal
      mockStreamText.mockImplementationOnce(async (request) => {
        signal = (request.requestOptions as { signal: AbortSignal }).signal
        signal.addEventListener('abort', () => controlled.close(), { once: true })
        return controlled.stream
      })

      const listener = new FakeListener('l:prompt')
      mgr.streamPrompt({
        streamId: 'prompt',
        uniqueModelId: 'provider-a::model-a',
        prompt: 'hello',
        listener
      })
      controlled.enqueue({ type: 'start' })
      await flushUntil(() => listener.chunks.length >= 1)

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
      expect(signal.aborted).toBe(false)
      expect(listener.pausedResults).toHaveLength(0)
      expect(listener.doneResults).toHaveLength(0)
      expect(listener.errorResults).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(90 * 60 * 1000 + 1)
      await flushUntil(() => listener.pausedResults.length > 0)
      expect(signal.aborted).toBe(true)
      expect(signal.reason).toBeInstanceOf(DOMException)
      expect(signal.reason.name).toBe('TimeoutError')
      expect(signal.reason.message).toBe('Stream idle timeout exceeded')
      expect(listener.pausedResults).toHaveLength(1)
      expect(listener.pausedResults[0].status).toBe('paused')
      expect(listener.doneResults).toHaveLength(0)
      expect(listener.errorResults).toHaveLength(0)
    })

    it('settles a timed-out execution as paused, not done', async () => {
      useWatchdogTimers()

      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        // 10ms idle timeout — the default pendingStream never emits, so the
        // idle timer fires and aborts exec.abortController on its own.
        request: { ...req('a'), requestOptions: { timeout: 10 } },
        listeners: [listener]
      })
      expect(mgr.inspect('a')!.status).toBe('pending')

      // Drive the idle timer off the fake clock, then let the abort propagate
      // through the loop on real microtasks.
      await vi.advanceTimersByTimeAsync(10)
      await flushUntil(() => listener.pausedResults.length > 0)

      // Terminal is paused (truncated reply persisted as paused), never a
      // success done.
      expect(listener.pausedResults).toHaveLength(1)
      expect(listener.doneResults).toHaveLength(0)
      expect(listener.pausedResults[0].status).toBe('paused')
      expect(mgr.inspect('a')!.status).toBe('aborted')
    })

    it('pauses the idle timer while a tool is awaiting approval — a long deliberation is not killed', async () => {
      // `IdleTimeoutController` is nothing but a `setTimeout`, so faking only
      // setTimeout/clearTimeout puts the watchdog entirely under test control
      // while `readUIMessageStream`'s accumulator keeps its real microtask /
      // setImmediate scheduling. Without this the test was a race: the re-arm
      // had to beat a 30ms wall clock (#17703).
      useWatchdogTimers()

      const controlled = controlledStream()
      mockStreamText.mockImplementationOnce(async () => controlled.stream)

      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: { ...req('a'), requestOptions: { timeout: 30 } },
        listeners: [listener]
      })

      // The approval-request chunk flows through the loop's onChunk callback, which re-arms the
      // idle watchdog to the generous approval bound (default 2 h). The stream then stays open with
      // no further chunks (the human is deliberating).
      controlled.enqueue({ type: 'start' })
      controlled.enqueue({ type: 'tool-approval-request', toolCallId: 'tc-1', approvalId: 'a-1' })

      // Wait for the listener to have actually seen the approval chunk: that is
      // the re-arm, and it is a state rather than an interval. The fake clock is
      // frozen meanwhile, so the 30ms watchdog cannot fire behind our back.
      await flushUntil(() => listener.chunks.length >= 2)

      // Only now let the clock jump — 10s is 300x the idle timeout, and still
      // far short of the 2h approval bound, so a live re-arm means no abort.
      await vi.advanceTimersByTimeAsync(10_000)

      expect(listener.pausedResults).toHaveLength(0)
      expect(mgr.inspect('a')!.status).not.toBe('aborted')
    })

    it('still bounds an approval wait — an unresponsive renderer is aborted after the approval timeout', async () => {
      useWatchdogTimers()
      // Tight approval bound so the test doesn't wait 2 h; the normal idle timeout stays longer so it
      // can't be what fires.
      const boundedMgr = createManager({ approvalIdleTimeoutMs: 40 })

      const controlled = controlledStream()
      mockStreamText.mockImplementationOnce(async () => controlled.stream)

      const listener = new FakeListener('l:a')
      startSingle(boundedMgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: { ...req('a'), requestOptions: { timeout: 10_000 } },
        listeners: [listener]
      })

      controlled.enqueue({ type: 'start' })
      controlled.enqueue({ type: 'tool-approval-request', toolCallId: 'tc-1', approvalId: 'a-1' })

      // Wait for the approval chunk to land (the re-arm) before moving the clock —
      // otherwise this only ever proves *some* timer fired, not the approval bound.
      await flushUntil(() => listener.chunks.length >= 2)

      // No approval response ever arrives (window closed/crashed) → the approval bound fires.
      await vi.advanceTimersByTimeAsync(40)
      await flushUntil(() => boundedMgr.inspect('a')!.status === 'aborted')

      expect(boundedMgr.inspect('a')!.status).toBe('aborted')
    })
  })

  // ── live finalMessage accumulation ──────────────────────────────

  describe('live finalMessage accumulation', () => {
    it.each(['topic-1', 'agent-session:session-1'])(
      'reports the final message text after accumulation for %s',
      async (topicId) => {
        vi.useRealTimers()
        const controlled = controlledStream()
        mockStreamText.mockImplementationOnce(async () => controlled.stream)
        startSingle(mgr, {
          topicId,
          modelId: 'provider-a::model-a',
          request: req(topicId),
          listeners: [new FakeListener(`l:${topicId}`)],
          isPersistentConversation: true
        })

        controlled.enqueue({ type: 'start' })
        for (const [id, text] of [
          ['intro', 'I will investigate.'],
          ['answer', '  The fix is ready.  '],
          ['empty', '  ']
        ]) {
          controlled.enqueue({ type: 'text-start', id })
          controlled.enqueue({ type: 'text-delta', id, delta: text })
          controlled.enqueue({ type: 'text-end', id })
        }
        controlled.enqueue({ type: 'reasoning-start', id: 'reasoning' })
        controlled.enqueue({ type: 'reasoning-delta', id: 'reasoning', delta: 'Private reasoning' })
        controlled.enqueue({ type: 'reasoning-end', id: 'reasoning' })
        controlled.enqueue({ type: 'finish' })
        controlled.close()

        await vi.waitFor(() => expect(conversationCompletedEvents).toHaveLength(1))
        expect(conversationCompletedEvents[0]).toMatchObject({
          topicId,
          responseText: 'I will investigate.\n  The fix is ready.'
        })
      }
    )

    it('uses the last finished model reply for a multi-model completion', async () => {
      vi.useRealTimers()
      const first = controlledStream()
      const second = controlledStream()
      mockStreamText.mockImplementationOnce(async () => first.stream).mockImplementationOnce(async () => second.stream)
      mgr.send({
        topicId: 'multi-reply',
        models: [
          { modelId: 'p::first', request: req('multi-reply') },
          { modelId: 'p::second', request: req('multi-reply') }
        ],
        listeners: [new FakeListener('l:multi-reply')],
        isPersistentConversation: true
      })

      for (const [stream, text] of [
        [second, 'Earlier reply'],
        [first, 'Last reply']
      ] as const) {
        stream.enqueue({ type: 'start' })
        stream.enqueue({ type: 'text-start', id: 'text' })
        stream.enqueue({ type: 'text-delta', id: 'text', delta: text })
        stream.enqueue({ type: 'text-end', id: 'text' })
        stream.enqueue({ type: 'finish' })
        stream.close()
        if (stream === second) {
          await vi.waitFor(() => expect(mgr.inspect('multi-reply')?.executions[1].status).toBe('done'))
          expect(conversationCompletedEvents).toHaveLength(0)
        }
      }

      await vi.waitFor(() => expect(conversationCompletedEvents).toHaveLength(1))
      expect(conversationCompletedEvents[0].responseText).toBe('Last reply')
    })

    it('writes exec.finalMessage via the accumulator before the terminal event fires', async () => {
      // readUIMessageStream relies on real microtask / timer scheduling
      // internally; fake timers starve its reader loop. Use real timers
      // for this test only — the afterEach swaps fake timers back in.
      vi.useRealTimers()

      const controlled = controlledStream()
      mockStreamText.mockImplementationOnce(async () => controlled.stream)

      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })

      // Feed a complete message — the AI SDK stream shape requires both
      // message-level `start` / `finish` boundaries and the text-part
      // triplet for readUIMessageStream to yield a UIMessage snapshot.
      controlled.enqueue({ type: 'start' })
      controlled.enqueue({ type: 'text-start', id: 'p1' })
      controlled.enqueue({ type: 'text-delta', id: 'p1', delta: 'hello' })
      controlled.enqueue({ type: 'text-end', id: 'p1' })
      controlled.enqueue({ type: 'finish' })
      controlled.close()

      // Let the tee → accumulator → terminal chain drain. Poll for the terminal
      // rather than betting a fixed 50ms is enough on a loaded runner (#17703).
      await vi.waitFor(() => expect(mgr.inspect('a')!.status).toBe('done'))

      const snap = mgr.inspect('a')!

      // The terminal event received the same finalMessage that inspect()
      // now reports — proof that the accumulator wrote before the terminal
      // broadcast rather than after it.
      expect(listener.doneResults).toHaveLength(1)
      expect(listener.doneResults[0].finalMessage).toEqual(snap.executions[0].finalMessage)

      const parts = (snap.executions[0].finalMessage?.parts ?? []) as Array<{ type: string; text?: string }>
      expect(parts.some((p) => p.type === 'text' && p.text === 'hello')).toBe(true)

      // Transport-side timings are the only thing the manager tracks —
      // `startedAt` is always set on execution-loop entry and `completedAt` when the
      // broadcast loop exits. Semantic timings (firstTextAt, reasoning*)
      // live on listeners that inspect chunk payloads; the manager itself
      // is chunk-shape-agnostic. Ordering invariants are the stable
      // contract; exact numbers depend on real-timer drift.
      const timings = snap.executions[0].timings
      expect(timings.startedAt).toBeGreaterThan(0)
      expect(timings.completedAt).toBeGreaterThanOrEqual(timings.startedAt)
      // Proof of the new layering: no semantic field leaks into the
      // transport-owned `exec.timings` — keeps manager robust to AI SDK
      // chunk shape changes.
      expect(timings).not.toHaveProperty('firstTextAt')
      expect(timings).not.toHaveProperty('reasoningStartedAt')

      // The same timings land in the terminal result the listener received
      // (snapshot copy, so equal-but-not-same-reference is expected).
      expect(listener.doneResults[0].timings).toEqual(timings)
    })
  })

  // ── mid-stream error chunk ──────────────────────────────────────
  // A provider can emit a terminal `{ type: 'error', errorText }` chunk
  // instead of throwing. `pipeStreamLoop` captures it as `streamErrorText`,
  // and `runExecutionLoop` routes it through `onExecutionError` with the
  // chunk text translated via `errorFromStreamChunk` (name: 'StreamError').

  describe('stream errors', () => {
    it.each(['reason', 'abort-error', 'real-error'] as const)(
      'keeps abort-shaped stream rejections low-noise after Stop: %s',
      async (kind) => {
        vi.useRealTimers()
        mockStreamText.mockImplementationOnce(async (request) => {
          const signal = (request.requestOptions as { signal: AbortSignal }).signal
          return new ReadableStream<UIMessageChunk>({
            start(controller) {
              signal.addEventListener(
                'abort',
                () =>
                  controller.error(
                    kind === 'reason'
                      ? signal.reason
                      : kind === 'abort-error'
                        ? new DOMException('Stream cancelled', 'AbortError')
                        : new Error('Provider unavailable')
                  ),
                { once: true }
              )
            }
          })
        })
        // Isolate the manager's retained-throw contract; the real pipe suppresses forwarding abort rejections.
        const pipe = vi.spyOn(pipeStreamLoopModule, 'pipeStreamLoop').mockImplementationOnce(async (stream) => {
          try {
            await stream.pipeTo(new WritableStream<UIMessageChunk>())
            throw new Error('Expected stream rejection')
          } catch (error) {
            return { threw: { error }, broadcastCompletedAt: performance.now() }
          }
        })
        try {
          const listener = new FakeListener('l:a')
          startSingle(mgr, {
            topicId: 'a',
            modelId: 'provider-a::model-a',
            request: req('a'),
            listeners: [listener]
          })
          await flushUntil(() => pipe.mock.calls.length === 1)
          mgr.abort('a', 'user-requested')
          await flushUntil(() => listener.errorResults.length === 1)

          expect(listener.errorResults[0].status).toBe('error')
          expect(listener.pausedResults).toEqual([])
          expect(listener.doneResults).toEqual([])
          if (kind === 'real-error') {
            expect(listener.errorResults[0].error).toMatchObject({
              message: 'Provider unavailable',
              streamStage: 'response-stream'
            })
            expect(mockMainLoggerService.error).toHaveBeenCalledWith(
              'AI stream error',
              expect.objectContaining({
                topicId: 'a',
                modelId: 'provider-a::model-a',
                stage: 'response-stream',
                origin: 'throw',
                cause: expect.objectContaining({ errorMessage: 'Provider unavailable' })
              })
            )
          } else {
            expect(listener.errorResults[0].error).not.toHaveProperty('streamStage')
            expect(mockMainLoggerService.error.mock.calls.filter(([message]) => message === 'AI stream error')).toEqual(
              []
            )
            expect(mockMainLoggerService.debug).toHaveBeenCalledWith('Execution aborted', {
              topicId: 'a',
              modelId: 'provider-a::model-a',
              reason: 'user-requested'
            })
          }
        } finally {
          pipe.mockRestore()
        }
      }
    )

    it('keeps a clean Stop on the paused path without an error record', async () => {
      vi.useRealTimers()
      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })
      mgr.abort('a', 'user-requested')
      await flushUntil(() => listener.pausedResults.length === 1)

      expect(listener.pausedResults[0].status).toBe('paused')
      expect(listener.errorResults).toEqual([])
      expect(listener.doneResults).toEqual([])
      expect(mockMainLoggerService.error).not.toHaveBeenCalled()
    })

    it.each(['', 'Provider unavailable'])(
      'retains partial text and correlated diagnostics for a chunk-only failure (%j)',
      async (errorText) => {
        vi.useRealTimers()
        const controlled = controlledStream()
        mockStreamText.mockResolvedValueOnce(controlled.stream)
        const listener = new FakeListener('l:a')
        const writes: PersistAssistantInput[] = []
        const persistence = new PersistenceListener({
          topicId: 'a',
          backend: {
            kind: 'temp',
            persistAssistant: (input) => {
              writes.push(input)
            }
          },
          onPersistFailed: (error) => {
            throw new Error(error.message ?? 'Persistence failed')
          }
        })
        const sender = Object.assign(new EventEmitter(), {
          isDestroyed: () => false
        }) as unknown as Electron.WebContents
        let view: MessageProjectionView | null = null
        view = await mgr.attachProjection(sender, 'a', 'subscription', (update) => {
          if (view && update.type !== 'parts') view = applyMessageProjectionUpdate(view, update)!
        })
        const started = startSingle(mgr, {
          topicId: 'a',
          modelId: 'provider-a::model-a',
          request: req('a'),
          listeners: [listener, persistence]
        })
        controlled.enqueue({ type: 'start', messageId: 'reply' })
        controlled.enqueue({ type: 'text-start', id: 't1' })
        controlled.enqueue({ type: 'text-delta', id: 't1', delta: 'Partial answer' })
        controlled.enqueue({ type: 'error', errorText })
        controlled.close()

        await vi.waitFor(() => expect(view?.kind === 'topic' && view.executions[0].status).toBe('error'))

        expect(listener.errorResults).toHaveLength(1)
        expect(listener.doneResults).toEqual([])
        expect(listener.pausedResults).toEqual([])
        const terminal = listener.errorResults[0]
        expect(terminal.error).toEqual({
          name: 'StreamError',
          message: errorText,
          stack: null,
          streamStage: 'response-stream'
        })
        expect(terminal.finalMessage?.parts).toContainEqual(
          expect.objectContaining({ type: 'text', text: 'Partial answer', state: 'done' })
        )
        expect(writes).toHaveLength(1)
        expect(writes[0].status).toBe('error')
        const persisted = writes[0].finalMessage?.parts.filter((part) => part.type === 'data-error')
        expect(persisted).toEqual([
          { type: 'data-error', data: { ...terminal.error, executionFailure: terminal.failure } }
        ])
        expect(terminal.failure).toMatchObject({
          retryable: false,
          failure: { reasonCode: 'unknown', source: { layer: 'runtime' } }
        })
        expect(view?.messages[0].parts).toEqual(writes[0].finalMessage?.parts)
        expect(mockMainLoggerService.error.mock.calls).toEqual([
          [
            'AI stream error',
            {
              topicId: 'a',
              modelId: 'provider-a::model-a',
              attemptId: started.executions[0].attemptId,
              stage: 'response-stream',
              origin: 'error-chunk',
              cause: { errorName: 'StreamError', errorMessage: errorText || '<string:0>' }
            }
          ]
        ])
        expect(JSON.stringify(mockMainLoggerService.error.mock.calls)).not.toMatch(/statusCode|responseBody|url/)
        const [message, detail] = mockMainLoggerService.error.mock.calls[0]
        const record = parseErrorLogLine(
          JSON.stringify({ timestamp: '2026-11-06 00:00:00.000', level: 'error', message, ...detail })
        )
        expect(record).toBeDefined()
        expect(diagnose([record!])).toContainEqual(expect.objectContaining({ ruleId: 'chat-stream-error', count: 1 }))
        mgr.detachProjection(sender, 'subscription')
        sender.emit('destroyed')
      }
    )

    it('recovers the provider HTTP status from chunk text so a 400 is not relabeled as a stream error', async () => {
      vi.useRealTimers()
      const errorText = '400: At most 3 image(s) may be provided in one prompt. (parameter=image)'
      const controlled = controlledStream()
      mockStreamText.mockResolvedValueOnce(controlled.stream)
      const listener = new FakeListener('l:a')
      const sender = Object.assign(new EventEmitter(), {
        isDestroyed: () => false
      }) as unknown as Electron.WebContents
      await mgr.attachProjection(sender, 'a', 'subscription', () => undefined)
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })
      controlled.enqueue({ type: 'start', messageId: 'reply' })
      controlled.enqueue({ type: 'error', errorText })
      controlled.close()

      await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))
      expect(listener.errorResults[0].error).toEqual({
        name: 'StreamError',
        message: errorText,
        stack: null,
        streamStage: 'response-stream',
        statusCode: 400
      })
      mgr.detachProjection(sender, 'subscription')
      sender.emit('destroyed')
    })

    it.each([400, 404, 429, 500])(
      'does not promote nested image-resource HTTP %s into provider status',
      async (status) => {
        vi.useRealTimers()
        const errorText = `invalid_request_error: The supplied image URL returned HTTP ${status}`
        const controlled = controlledStream()
        mockStreamText.mockResolvedValueOnce(controlled.stream)
        const listener = new FakeListener('l:a')
        const sender = Object.assign(new EventEmitter(), {
          isDestroyed: () => false
        }) as unknown as Electron.WebContents
        await mgr.attachProjection(sender, 'a', 'subscription', () => undefined)
        startSingle(mgr, {
          topicId: 'a',
          modelId: 'provider-a::model-a',
          request: req('a'),
          listeners: [listener]
        })
        controlled.enqueue({ type: 'start', messageId: 'reply' })
        controlled.enqueue({ type: 'error', errorText })
        controlled.close()

        await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))
        expect(listener.errorResults[0].error).toEqual({
          name: 'StreamError',
          message: errorText,
          stack: null,
          streamStage: 'response-stream'
        })
        mgr.detachProjection(sender, 'subscription')
        sender.emit('destroyed')
      }
    )

    it('keeps app-owned guidance when lossy chunk text precedes a typed rejection', async () => {
      vi.useRealTimers()
      const typedError = Object.assign(new Error('Missing finish reason'), {
        name: 'MissingFinishReasonError',
        i18nKey: 'missing_finish_reason',
        providerId: 'provider-a',
        modelId: 'model-a'
      })
      let pulls = 0
      mockStreamText.mockResolvedValueOnce(
        new ReadableStream({
          pull(controller) {
            if (pulls++ === 0) controller.enqueue({ type: 'error', errorText: 'lossy chunk text' })
            else controller.error(typedError)
          }
        })
      )
      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })

      await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))

      expect(listener.errorResults[0].error).toMatchObject({
        name: 'MissingFinishReasonError',
        message: 'Missing finish reason',
        i18nKey: 'missing_finish_reason',
        providerId: 'provider-a',
        modelId: 'model-a',
        streamStage: 'response-stream'
      })
    })

    it('keeps a local SQLite cause when the stream also reports a generic error chunk', async () => {
      vi.useRealTimers()
      const cause = new Database.SqliteError('no such column: "created_at"', 'SQLITE_ERROR')
      let sentError = false
      mockStreamText.mockResolvedValueOnce(
        new ReadableStream({
          pull(controller) {
            if (sentError) controller.error(new Error('Failed query: private SQL and values', { cause }))
            else {
              sentError = true
              controller.enqueue({ type: 'error', errorText: 'Response interrupted' })
            }
          }
        })
      )
      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })

      await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))
      expect(listener.errorResults[0].error).toMatchObject({
        message: '[SQLITE_ERROR] no such column: "created_at"',
        errorSource: 'local',
        streamStage: 'response-stream'
      })
    })

    it.each(['clean', 'provider-error', 'source-error', 'abort'] as const)(
      'retains partial content after an accumulation failure and selects the correct terminal outcome (%s)',
      async (ending) => {
        vi.useRealTimers()
        const controlled = controlledStream()
        mockStreamText.mockResolvedValueOnce(controlled.stream)
        const listener = new FakeListener('l:a')
        const writes: PersistAssistantInput[] = []
        const persistence = new PersistenceListener({
          topicId: 'a',
          backend: {
            kind: 'temp',
            persistAssistant: (input) => {
              writes.push(input)
            }
          },
          onPersistFailed: (error) => {
            throw new Error(error.message ?? 'Persistence failed')
          }
        })
        startSingle(mgr, {
          topicId: 'a',
          modelId: 'provider-a::model-a',
          request: req('a'),
          listeners: [listener, persistence]
        })
        const chunks: UIMessageChunk[] = [
          { type: 'start', messageId: 'reply' },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'Preserved content' },
          { type: 'reasoning-end', id: 'missing' },
          ...Array.from({ length: 32 }, (): UIMessageChunk => ({ type: 'text-delta', id: 't1', delta: ' later' }))
        ]
        for (const chunk of chunks) controlled.enqueue(chunk)
        if (ending === 'provider-error') controlled.enqueue({ type: 'error', errorText: 'Provider unavailable' })
        if (ending === 'abort' || ending === 'source-error') {
          await flushUntil(() => listener.chunks.length === chunks.length)
          if (ending === 'abort') mgr.abort('a', 'user-stop')
          else controlled.error(new Error('Source disconnected'))
        } else controlled.close()

        await flushUntil(() => listener.errorResults.length + listener.pausedResults.length === 1)

        expect(listener.chunks.slice(0, chunks.length)).toEqual(chunks)
        expect(listener.doneResults).toEqual([])
        const terminal = listener.errorResults[0] ?? listener.pausedResults[0]
        expect(terminal.finalMessage?.parts).toContainEqual(
          expect.objectContaining({ type: 'text', text: 'Preserved content' })
        )
        expect(writes).toHaveLength(1)
        expect(writes[0].status).toBe(ending === 'abort' ? 'paused' : 'error')
        expect(writes[0].finalMessage?.parts).toContainEqual(
          expect.objectContaining({ type: 'text', text: 'Preserved content', state: 'done' })
        )
        if (ending === 'abort') {
          expect(listener.errorResults).toEqual([])
          expect(terminal.status).toBe('paused')
          expect(mgr.inspect('a')!.status).toBe('aborted')
        } else if (ending === 'provider-error') {
          expect(listener.errorResults[0].error).toMatchObject({ name: 'StreamError', message: 'Provider unavailable' })
        } else if (ending === 'source-error') {
          expect(listener.errorResults[0].error).toMatchObject({ message: 'Source disconnected' })
        } else {
          expect(listener.errorResults[0].error.executionFailure).toMatchObject({
            retryable: false,
            failure: { reasonCode: 'internal', source: { layer: 'host' } }
          })
          expect(writes[0].finalMessage?.parts).toContainEqual(
            expect.objectContaining({
              type: 'data-error',
              data: expect.objectContaining({ executionFailure: listener.errorResults[0].error.executionFailure })
            })
          )
          expect(mgr.inspect('a')!.status).toBe('error')
        }
      }
    )

    it.each([
      { statusCode: 400, isRetryable: false, message: 'Maximum context length exceeded' },
      { statusCode: 503, isRetryable: true, message: 'Upstream unavailable' }
    ])(
      'serializes API error status $statusCode and retryability from a rejecting stream',
      async ({ statusCode, isRetryable, message }) => {
        vi.useRealTimers()

        const apiError = new APICallError({
          message,
          url: 'https://api.example.com/chat/completions',
          requestBodyValues: {},
          statusCode,
          responseHeaders: {},
          responseBody: '',
          isRetryable
        })
        mockStreamText.mockResolvedValueOnce(
          new ReadableStream({
            start(controller) {
              controller.error(apiError)
            }
          })
        )

        const listener = new FakeListener('l:a')
        startSingle(mgr, {
          topicId: 'a',
          modelId: 'provider-a::model-a',
          request: req('a'),
          listeners: [listener]
        })

        await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))

        expect(listener.errorResults[0].error).toMatchObject({ statusCode, isRetryable, message })
      }
    )

    it('does not treat an undefined stream rejection as successful completion', async () => {
      vi.useRealTimers()

      mockStreamText.mockResolvedValueOnce(
        new ReadableStream({
          start(controller) {
            controller.error(undefined)
          }
        })
      )

      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })

      await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))

      expect(listener.errorResults[0].error).toMatchObject({ message: 'undefined' })
      expect(mgr.inspect('a')!.status).toBe('error')
    })

    it('extracts a safe message from a structured provider stream rejection', async () => {
      vi.useRealTimers()

      mockStreamText.mockResolvedValueOnce(
        new ReadableStream({
          start(controller) {
            controller.error({
              type: 'error',
              sequence_number: 2,
              error: {
                code: 'credit_balance_exhausted',
                message: 'You have no credits remaining.'
              },
              apiKey: 'object-secret',
              prompt: 'private prompt'
            })
          }
        })
      )

      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })

      await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))

      expect(listener.errorResults[0].error).toEqual({
        name: null,
        message: 'You have no credits remaining.',
        stack: null,
        reportingHandled: true,
        streamStage: 'response-stream'
      })
      expect(JSON.stringify(listener.errorResults[0].error)).not.toMatch(/object-secret|private prompt/)
      expect(mockMainLoggerService.error).toHaveBeenCalledWith(
        'AI stream error',
        expect.objectContaining({
          topicId: 'a',
          modelId: 'provider-a::model-a',
          errorMessage: 'You have no credits remaining.',
          operation: 'chat.stream.consume',
          attemptId: listener.errorResults[0].attemptId,
          stage: 'response-stream',
          origin: 'throw',
          cause: { errorMessage: 'You have no credits remaining.' }
        })
      )
      expect(JSON.stringify(mockMainLoggerService.error.mock.calls)).not.toMatch(/object-secret|private prompt/)
      expect(mgr.inspect('a')!.status).toBe('error')
    })

    it('routes a terminal error chunk through onExecutionError with the translated stream error', async () => {
      // readUIMessageStream's accumulator needs real microtask / timer
      // scheduling; fake timers starve its reader loop (see live finalMessage
      // test). The afterEach swaps fake timers back in.
      vi.useRealTimers()

      const controlled = controlledStream()
      mockStreamText.mockImplementationOnce(async () => controlled.stream)

      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })

      // Provider surfaces a terminal error chunk rather than throwing.
      controlled.enqueue({ type: 'error', errorText: 'boom' })
      controlled.close()

      // Let the tee → broadcast → terminal chain drain.
      await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))

      expect(listener.errorResults[0].error).toEqual({
        name: 'StreamError',
        message: 'boom',
        stack: null,
        streamStage: 'response-stream'
      })
      expect(listener.errorResults[0].status).toBe('error')
      expect(mgr.inspect('a')!.status).toBe('error')
    })

    it('keeps the thrown error when a lossy error chunk precedes it', async () => {
      // The chunk carries only `error.message`; rebuilding from it would drop the
      // status code and safe provider detail that classification and the error block need.
      vi.useRealTimers()

      const apiError = new APICallError({
        message: 'Forbidden',
        cause: new Error('Nested transport diagnostic'),
        url: 'https://llm.example.com/v1/chat/completions?api_key=fixture-secret',
        requestBodyValues: { messages: [{ role: 'user', content: 'private prompt' }] },
        statusCode: 403,
        responseHeaders: {},
        responseBody: '{"detail":"no access to this model"}',
        isRetryable: false
      })
      // Deliver the chunk on the first pull and reject on the next, so the broadcast loop
      // records `streamErrorText` *and* `threw` — the desync case where both are set.
      let pulls = 0
      mockStreamText.mockResolvedValueOnce(
        new ReadableStream({
          pull(controller) {
            pulls += 1
            if (pulls === 1) controller.enqueue({ type: 'error', errorText: 'Forbidden' })
            else controller.error(apiError)
          }
        })
      )

      const listener = new FakeListener('l:a')
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request: req('a'),
        listeners: [listener]
      })

      await vi.waitFor(() => expect(listener.errorResults).toHaveLength(1))

      expect(listener.errorResults[0].error).toEqual({
        name: 'AI_APICallError',
        message: 'no access to this model',
        providerErrorCategory: 'permission',
        reportingHandled: true,
        stack: null,
        cause: null,
        url: '',
        requestBodyValues: null,
        statusCode: 403,
        responseHeaders: null,
        responseBody: null,
        isRetryable: false,
        data: null,
        streamStage: 'response-stream'
      })
      expect(mockMainLoggerService.error.mock.calls).toHaveLength(1)
      expect(mockMainLoggerService.error.mock.calls[0]).toEqual([
        'AI stream error',
        expect.objectContaining({
          topicId: 'a',
          modelId: 'provider-a::model-a',
          attemptId: listener.errorResults[0].attemptId,
          stage: 'response-stream',
          origin: 'throw',
          operation: 'chat.stream.consume',
          failure: expect.objectContaining({ source: 'provider', kind: 'expected', reason: 'permission' }),
          cause: {
            errorName: 'AI_APICallError',
            errorMessage: '<string:9>',
            statusCode: 403,
            isRetryable: false,
            url: 'https://llm.example.com/v1/chat/completions?api_key=%3Credacted%3E',
            requestShape: { messages: [{ role: 'user', content: '<string:14>' }] },
            responseHeaders: {},
            responseBody: { detail: '<string:23>' },
            cause: expect.objectContaining({ errorName: 'Error', errorMessage: '<string:27>' })
          },
          chunk: { errorMessage: 'Forbidden' }
        })
      ])
      expect(JSON.stringify([listener.errorResults[0].error, mockMainLoggerService.error.mock.calls])).not.toMatch(
        /fixture-secret|private prompt/
      )
    })
  })

  // ── continue-conversation accumulator seed ──────────────────────
  // When the last incoming message is an assistant turn (the tool-approval
  // continue / continue-conversation resume), `runExecutionLoop` seeds
  // `readUIMessageStream` with it (AiStreamManager.ts ~803-805). Without the
  // seed the accumulator's `getToolInvocation` throws on the resumed
  // tool-part ids and silently halts, so `exec.finalMessage` never lands.

  describe('continue-conversation accumulator seed', () => {
    it('seeds the accumulator from a trailing assistant message so finalMessage accumulates', async () => {
      // readUIMessageStream relies on real microtask / timer scheduling.
      vi.useRealTimers()

      const controlled = controlledStream()
      mockStreamText.mockImplementationOnce(async () => controlled.stream)

      // The resumed assistant turn carries a tool part still awaiting its
      // output (input-available). The continuation stream below references
      // that same toolCallId via `tool-output-available`; only the seed lets
      // readUIMessageStream's `getToolInvocation` find the part instead of
      // throwing "No tool invocation found" and halting the accumulator.
      const resumedAssistant = {
        id: 'assistant-resume',
        role: 'assistant',
        parts: [
          {
            type: 'tool-myTool',
            toolCallId: 'tc-1',
            state: 'input-available',
            input: { q: 'x' }
          }
        ]
      } as unknown as CherryUIMessage

      const listener = new FakeListener('l:a')
      const request = { ...req('a'), messages: [resumedAssistant] }
      startSingle(mgr, {
        topicId: 'a',
        modelId: 'provider-a::model-a',
        request,
        listeners: [listener]
      })

      // Continuation: resolve the pre-existing tool call (references the seed's
      // toolCallId), then append text. Without the seed, the tool-output chunk
      // throws inside the accumulator and the later text never accumulates.
      controlled.enqueue({ type: 'start', messageId: 'assistant-resume' })
      controlled.enqueue({ type: 'tool-output-available', toolCallId: 'tc-1', output: { ok: true } })
      controlled.enqueue({ type: 'text-start', id: 'p1' })
      controlled.enqueue({ type: 'text-delta', id: 'p1', delta: 'continued' })
      controlled.enqueue({ type: 'text-end', id: 'p1' })
      controlled.enqueue({ type: 'finish' })
      controlled.close()

      await vi.waitFor(() => expect(mgr.inspect('a')!.status).toBe('done'))

      const snap = mgr.inspect('a')!
      // The accumulator did not halt — finalMessage landed with the appended
      // text AND the resolved tool output.
      const parts = (snap.executions[0].finalMessage?.parts ?? []) as Array<{
        type: string
        text?: string
        state?: string
      }>
      expect(parts.some((p) => p.type === 'text' && p.text === 'continued')).toBe(true)
      expect(parts.some((p) => p.type === 'tool-myTool' && p.state === 'output-available')).toBe(true)
    })
  })

  // ── Topic status broadcast ──────────────────────────────────────
  //
  // These tests cover the `topic.stream.statuses.${topicId}` SharedCache
  // entries — Main's `AiStreamManager.broadcastTopicStatus` writes every
  // state transition under the per-topic template key, and the renderer's
  // `useTopicStreamStatus` hook reacts via `useSharedCache`. The
  // assertions inspect the sequence of `setShared` calls per topic to
  // verify both status transitions and `activeExecutions` updates.

  describe('topic status broadcast', () => {
    /** Every value written under `topic.stream.statuses.${topicId}` for the given topic. */
    const statusWritesFor = (topicId: string) =>
      fakeCacheService.setShared.mock.calls
        .filter(([key]) => key === `topic.stream.statuses.${topicId}`)
        .map(
          ([, value]) =>
            value as {
              status: string
              turnId?: string
              activeExecutions: Array<{ executionId: string; anchorMessageId?: string }>
              lastCompletedAt?: number
            } | null
        )

    /** Status values for a single topic across every write. */
    const statusSequence = (topicId: string): string[] =>
      statusWritesFor(topicId)
        .map((entry) => entry?.status)
        .filter((s): s is string => s !== undefined)

    beforeEach(() => {
      sharedCacheStore.clear()
      fakeCacheService.setShared.mockClear()
      fakeCacheService.getShared.mockClear()
    })

    it.each(['done', 'paused', 'error'] as const)(
      'keeps a replacement stream authoritative after a stale %s callback resumes',
      async (terminalKind) => {
        const topicId = `stale-${terminalKind}`
        const modelId = 'p::m'
        const staleListener = new FakeListener(`wc:stale-${terminalKind}`)
        let releaseTerminal!: () => void
        const terminalBlocked = new Promise<void>((resolve) => {
          releaseTerminal = resolve
        })
        const blockTerminal = () => terminalBlocked

        if (terminalKind === 'done') staleListener.onDoneImpl = blockTerminal
        else if (terminalKind === 'paused') staleListener.onPausedImpl = blockTerminal
        else staleListener.onErrorImpl = blockTerminal

        // Keep the real execution loop parked so the paused case is driven exactly once by the
        // explicit abort + onExecutionPaused pair below.
        if (terminalKind === 'paused') {
          mockStreamText.mockImplementationOnce(() => new Promise<ReadableStream<UIMessageChunk>>(() => {}))
        }

        startSingle(mgr, {
          topicId,
          modelId,
          request: req(topicId),
          listeners: [staleListener]
        })
        const staleTurnId = statusWritesFor(topicId).at(-1)?.turnId

        let staleTerminalPromise: Promise<void>
        if (terminalKind === 'done') {
          staleTerminalPromise = mgr.onExecutionDone(topicId, modelId)
        } else if (terminalKind === 'paused') {
          mgr.abort(topicId, 'user-stop')
          staleTerminalPromise = mgr.onExecutionPaused(topicId, modelId)
        } else {
          staleTerminalPromise = mgr.onExecutionError(topicId, modelId, error('stale failure'))
        }

        const staleTerminalResults =
          terminalKind === 'done'
            ? staleListener.doneResults
            : terminalKind === 'paused'
              ? staleListener.pausedResults
              : staleListener.errorResults
        expect(staleTerminalResults).toHaveLength(1)

        const replacementListener = new FakeListener(`wc:replacement-${terminalKind}`)
        startSingle(mgr, {
          topicId,
          modelId,
          request: req(topicId),
          listeners: [replacementListener]
        })
        const replacementPending = statusWritesFor(topicId).at(-1)!
        const replacementTurnId = replacementPending.turnId
        expect(replacementPending.status).toBe('pending')
        expect(replacementTurnId).not.toBe(staleTurnId)

        mgr.enqueuePendingSteer(topicId, `steer-${terminalKind}`)
        const dispatchSpy = vi.spyOn(mgr, 'dispatch').mockResolvedValue({ mode: 'started', executionIds: [] } as any)

        releaseTerminal()
        await staleTerminalPromise

        expect(statusWritesFor(topicId).at(-1)).toMatchObject({
          status: 'pending',
          turnId: replacementTurnId
        })
        expect(mgr.inspect(topicId)).toMatchObject({
          status: 'pending',
          listenerIds: expect.arrayContaining([replacementListener.id])
        })
        expect(mgr.hasPendingSteer(topicId)).toBe(true)

        vi.advanceTimersByTime(31_000)
        expect(mgr.inspect(topicId)).toMatchObject({
          status: 'pending',
          listenerIds: expect.arrayContaining([replacementListener.id])
        })

        await mgr.onExecutionDone(topicId, modelId)
        // `scheduleNextChatTurn` launches the continuation detached (`queueMicrotask` + `void`),
        // so the terminal resolving says nothing about the dispatch having run yet.
        await flushMicrotasksUntil(() => dispatchSpy.mock.calls.length > 0)
        expect(dispatchSpy).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            trigger: 'steer-continuation',
            topicId,
            userMessageId: `steer-${terminalKind}`
          })
        )
      }
    )

    it('runs the terminal lifecycle when the stream remains current after listener dispatch', async () => {
      const topicId = 'current-terminal'
      const listener = new FakeListener('wc:current-terminal')
      let releaseTerminal!: () => void
      const terminalBlocked = new Promise<void>((resolve) => {
        releaseTerminal = resolve
      })
      listener.onDoneImpl = () => terminalBlocked

      startSingle(mgr, {
        topicId,
        modelId: 'p::m',
        request: req(topicId),
        listeners: [listener]
      })
      const turnId = statusWritesFor(topicId).at(-1)?.turnId
      const terminalPromise = mgr.onExecutionDone(topicId, 'p::m')

      expect(listener.doneResults).toHaveLength(1)
      expect(statusWritesFor(topicId).at(-1)).toMatchObject({ status: 'pending', turnId })

      releaseTerminal()
      await terminalPromise

      expect(statusWritesFor(topicId).at(-1)).toMatchObject({ status: 'done', turnId })
      expect(mgr.inspect(topicId)?.status).toBe('done')

      vi.advanceTimersByTime(31_000)
      expect(mgr.inspect(topicId)).toBeUndefined()
    })

    it('records pending on send, streaming on first chunk, done on terminal; grace-period cleanup is silent', async () => {
      startSingle(mgr, {
        topicId: 't',
        modelId: 'p::m',
        request: req('t'),
        listeners: [new FakeListener('l:t')]
      })
      expect(statusSequence('t')).toEqual(['pending'])

      // First chunk flips pending → streaming.
      mgr.onChunk('t', 'p::m', chunk('hi'))
      expect(statusSequence('t')).toEqual(['pending', 'streaming'])

      // Subsequent chunks do NOT re-write — `onChunk` only transitions on
      // the first chunk (`stream.status === 'pending'` guard).
      mgr.onChunk('t', 'p::m', chunk('ho'))
      expect(statusSequence('t')).toEqual(['pending', 'streaming'])

      await mgr.onExecutionDone('t', 'p::m')
      expect(statusSequence('t')).toEqual(['pending', 'streaming', 'done'])
      expect(new Set(statusWritesFor('t').map((entry) => entry?.turnId)).size).toBe(1)
      expect(conversationCompletedEvents).toEqual([])

      // Grace-period cleanup does not write again — the `done` value
      // lingers in SharedCache so renderers can observe the terminal
      // transition; per-window "already animated" is tracked off-schema
      // via `topic.stream.last_seen_completion.*`.
      vi.advanceTimersByTime(31_000)
      expect(statusSequence('t')).toEqual(['pending', 'streaming', 'done'])
    })

    it('carries the completed task into an Agent continuation launched inside the terminal listener', async () => {
      const topicId = 'agent-session:listener-batch'
      const first = new FakeListener('agent-terminal')
      first.onDoneImpl = () => {
        first.onDoneImpl = undefined
        queueMicrotask(() => {
          mgr.startRuntimeTurn({
            topicId,
            modelId: 'p::m',
            request: { ...req(topicId), messages: [{ id: 'second-user', role: 'user', parts: [] }] },
            listeners: []
          })
        })
      }
      mockWillContinueTopic.mockReturnValue(true)
      mgr.startRuntimeTurn({
        topicId,
        modelId: 'p::m',
        request: { ...req(topicId), messages: [{ id: 'first-user', role: 'user', parts: [] }] },
        listeners: [first]
      })
      await mgr.onExecutionDone(topicId, 'p::m')
      await vi.advanceTimersByTimeAsync(0)
      mockWillContinueTopic.mockReturnValue(false)
      await mgr.onExecutionDone(topicId, 'p::m')
      expect(conversationCompletedEvents).toHaveLength(1)
      expect(conversationCompletedEvents[0]).toMatchObject({ completedTaskCount: 2 })
    })

    it('counts distinct user tasks across a continuous Agent queue and starts fresh after draining', async () => {
      const topicId = 'agent-session:batch-session'
      for (let index = 0; index < 7; index++) {
        mockWillContinueTopic.mockReturnValue(index < 6)
        mgr.startRuntimeTurn({
          topicId,
          modelId: 'p::m',
          request: {
            ...req(topicId),
            messages: [{ id: `user-${index}`, role: 'user', parts: [{ type: 'text', text: 'Next task' }] }]
          },
          listeners: [new FakeListener(`batch:${index}`)]
        })
        await mgr.onExecutionDone(topicId, 'p::m')
        await mgr.onExecutionDone(topicId, 'p::m')
        expect(conversationCompletedEvents).toHaveLength(index === 6 ? 1 : 0)
      }
      expect(conversationCompletedEvents[0]).toMatchObject({ completedTaskCount: 7 })

      mgr.startRuntimeTurn({ topicId, modelId: 'p::m', request: req(topicId), listeners: [] })
      await mgr.onExecutionDone(topicId, 'p::m')
      expect(conversationCompletedEvents).toHaveLength(2)
      expect(conversationCompletedEvents[1]).not.toHaveProperty('completedTaskCount')
    })

    it('counts all injected user tasks while excluding autonomous seed messages', async () => {
      const topicId = 'agent-session:injected-batch'
      const start = (taskIds: string[]) =>
        mgr.startRuntimeTurn({
          topicId,
          modelId: 'p::m',
          taskIds,
          request: { ...req(topicId), messages: [{ id: 'synthetic-seed', role: 'user', parts: [] }] },
          listeners: []
        })
      start([])
      await mgr.onExecutionDone(topicId, 'p::m')
      expect(conversationCompletedEvents).toHaveLength(1)
      expect(conversationCompletedEvents[0]).not.toHaveProperty('completedTaskCount')
      mockWillContinueTopic.mockReturnValue(true)
      start(['u1', 'u2', 'u3', 'u4', 'u5'])
      await mgr.onExecutionDone(topicId, 'p::m')
      mockWillContinueTopic.mockReturnValue(false)
      start(['u5', 'u6', 'u7'])
      await mgr.onExecutionDone(topicId, 'p::m')
      expect(conversationCompletedEvents).toHaveLength(2)
      expect(conversationCompletedEvents[1]).toMatchObject({ completedTaskCount: 7 })
    })

    it.each(['none', 'paused', 'persistence'] as const)(
      'reports a successful retry only when no sibling failure remains: %s',
      async (remaining) => {
        const topicId = 'retry-completion'
        const aborted = new AbortController()
        const siblingAbort = new AbortController()
        const listener = new FakeListener('retry-observer')
        const persistence = new FakeListener('retry-persistence', 'persistence')
        persistence.onDoneImpl = (result) => {
          if (remaining === 'persistence' && result.modelId === 'p::b')
            throw new TerminalPersistenceError('write failed')
        }
        mockGetMessageById.mockImplementation((id) => ({
          id,
          role: 'assistant',
          topicId,
          parentId: 'user-1',
          siblingsGroupId: 7
        }))
        mgr.send({
          topicId,
          isPersistentConversation: true,
          siblingsGroupId: 7,
          models: [
            { modelId: 'p::a', request: { ...req(topicId), messageId: 'assistant-a' }, abortController: aborted },
            { modelId: 'p::b', request: { ...req(topicId), messageId: 'assistant-b' }, abortController: siblingAbort },
            ...(remaining === 'none' ? [] : [{ modelId: 'p::c' as const, request: req(topicId) }])
          ],
          listeners: [listener, persistence]
        })
        aborted.abort('user-requested')
        await vi.waitFor(() => expect(listener.pausedResults).toHaveLength(1))
        if (remaining === 'paused') {
          siblingAbort.abort('user-requested')
          await vi.waitFor(() => expect(listener.pausedResults).toHaveLength(2))
        } else if (remaining === 'persistence') await mgr.onExecutionDone(topicId, 'p::b')
        await expect(mgr.awaitExecutionRetry(topicId, 'p::a', 'assistant-a', 'user-1', 7)).resolves.toMatchObject({
          mode: 'replace-live'
        })
        mgr.send({
          topicId,
          siblingsGroupId: 7,
          models: [{ modelId: 'p::a', request: { ...req(topicId), messageId: 'assistant-a' } }],
          listeners: [],
          liveExecutionChange: { mode: 'replace', parentAnchorId: 'user-1', siblingsGroupId: 7 }
        })
        await mgr.onExecutionDone(topicId, 'p::a')
        expect(conversationCompletedEvents).toEqual([])
        await mgr.onExecutionDone(topicId, remaining === 'none' ? 'p::b' : 'p::c')
        expect(conversationCompletedEvents).toHaveLength(remaining === 'none' ? 1 : 0)
      }
    )

    it('reports one persistent assistant completion after all models finish', async () => {
      vi.setSystemTime(1_234)

      mgr.send({
        topicId: 'topic-1',
        models: [
          { modelId: 'p::m1', request: req('topic-1') },
          { modelId: 'p::m2', request: req('topic-1') }
        ],
        listeners: [new FakeListener('l:topic-1')],
        isPersistentConversation: true
      })
      await mgr.onExecutionDone('topic-1', 'p::m1')
      expect(conversationCompletedEvents).toEqual([])

      await mgr.onExecutionDone('topic-1', 'p::m2')

      expect(conversationCompletedEvents).toEqual([
        {
          topicId: 'topic-1',
          turnId: expect.stringMatching(/^\d+:\d+$/),
          completedAt: 1_234
        }
      ])
    })

    it('does not report a completion for a stream without a persistent completion target', async () => {
      startSingle(mgr, {
        topicId: 'topic-1',
        modelId: 'p::m',
        request: req('topic-1'),
        listeners: [new FakeListener('l:topic-1')]
      })
      await mgr.onExecutionDone('topic-1', 'p::m')

      expect(conversationCompletedEvents).toEqual([])
    })

    it('treats runtime turns as persistent conversations without caller metadata', async () => {
      vi.setSystemTime(2_345)

      mgr.startRuntimeTurn({
        topicId: 'agent-session:session-1',
        modelId: 'p::m',
        request: req('agent-session:session-1'),
        listeners: [new FakeListener('l:session-1')]
      })
      await mgr.onExecutionDone('agent-session:session-1', 'p::m')

      expect(conversationCompletedEvents).toEqual([
        {
          topicId: 'agent-session:session-1',
          turnId: expect.stringMatching(/^\d+:\d+$/),
          completedAt: 2_345
        }
      ])
    })

    it('sets lastCompletedAt only on done; carries forward through subsequent live; bumps on next done', async () => {
      // First turn: lastCompletedAt unset while pending/streaming, populated on done.
      const baseNow = 1_000_000
      vi.setSystemTime(baseNow)

      startSingle(mgr, {
        topicId: 't',
        modelId: 'p::m',
        request: req('t'),
        listeners: [new FakeListener('l:t')]
      })
      expect(statusWritesFor('t').at(-1)?.lastCompletedAt).toBeUndefined()

      mgr.onChunk('t', 'p::m', chunk('hi'))
      expect(statusWritesFor('t').at(-1)?.lastCompletedAt).toBeUndefined()

      vi.setSystemTime(baseNow + 100)
      await mgr.onExecutionDone('t', 'p::m')
      const firstDone = statusWritesFor('t').at(-1)
      expect(firstDone?.status).toBe('done')
      expect(firstDone?.lastCompletedAt).toBe(baseNow + 100)
      const firstCompletion = firstDone!.lastCompletedAt!

      // Second turn launches before grace-period eviction — the cache entry
      // is the prior 'done', so the new 'pending'/'streaming' broadcasts must
      // carry-forward the prior `lastCompletedAt` (otherwise renderer would
      // think the previous completion was rescinded).
      vi.setSystemTime(baseNow + 200)
      startSingle(mgr, {
        topicId: 't',
        modelId: 'p::m',
        request: req('t'),
        listeners: [new FakeListener('l:t2')]
      })
      expect(statusWritesFor('t').at(-1)?.status).toBe('pending')
      expect(statusWritesFor('t').at(-1)?.lastCompletedAt).toBe(firstCompletion)

      mgr.onChunk('t', 'p::m', chunk('hello again'))
      expect(statusWritesFor('t').at(-1)?.status).toBe('streaming')
      expect(statusWritesFor('t').at(-1)?.lastCompletedAt).toBe(firstCompletion)

      // Second done bumps to a strictly greater timestamp.
      vi.setSystemTime(baseNow + 300)
      await mgr.onExecutionDone('t', 'p::m')
      const secondDone = statusWritesFor('t').at(-1)
      expect(secondDone?.status).toBe('done')
      expect(secondDone?.lastCompletedAt).toBe(baseNow + 300)
      expect(secondDone!.lastCompletedAt!).toBeGreaterThan(firstCompletion)
    })

    it('does not set lastCompletedAt for non-done terminals (aborted, error)', async () => {
      startSingle(mgr, {
        topicId: 't',
        modelId: 'p::m',
        request: req('t'),
        listeners: [new FakeListener('l:t')],
        isPersistentConversation: true
      })
      mgr.abort('t', 'user-stop')
      await vi.runAllTimersAsync()

      const abortedEntry = statusWritesFor('t').at(-1)
      expect(abortedEntry?.status).toBe('aborted')
      expect(abortedEntry?.lastCompletedAt).toBeUndefined()
      expect(conversationCompletedEvents).toEqual([])
    })

    it('records aborted when the user stops the stream', async () => {
      startSingle(mgr, {
        topicId: 't',
        modelId: 'p::m',
        request: req('t'),
        listeners: [new FakeListener('l:t')]
      })
      mgr.abort('t', 'user-stop')
      await vi.runAllTimersAsync()

      expect(statusSequence('t')).toEqual(['pending', 'aborted'])
    })

    it('records error when an execution errors before any chunk', async () => {
      startSingle(mgr, {
        topicId: 't',
        modelId: 'p::m',
        request: req('t'),
        listeners: [new FakeListener('l:t')],
        isPersistentConversation: true
      })
      await mgr.onExecutionError('t', 'p::m', error('boom'))

      // pending → error directly; we never fabricate a `streaming` transition
      // when no chunks ever flowed.
      expect(statusSequence('t')).toEqual(['pending', 'error'])
      expect(conversationCompletedEvents).toEqual([])
    })

    it('records awaiting-approval when an execution completes paused on a tool-approval-request', async () => {
      startSingle(mgr, {
        topicId: 't',
        modelId: 'p::m',
        request: req('t'),
        listeners: [new FakeListener('l:t')],
        isPersistentConversation: true
      })

      // `tool-approval-request` records the pending toolCallId and flips pending → streaming.
      mgr.onChunk('t', 'p::m', { type: 'tool-approval-request' } as UIMessageChunk)
      expect(statusSequence('t')).toEqual(['pending', 'streaming'])

      // MCP needsApproval ends the stream cleanly via `done`; resolveTerminalStatus
      // overrides the would-be `done` to `awaiting-approval` because the execution
      // is still paused on the approval request.
      await mgr.onExecutionDone('t', 'p::m')
      expect(statusSequence('t')).toEqual(['pending', 'streaming', 'awaiting-approval'])
      expect(mgr.inspect('t')!.status).toBe('awaiting-approval')
      expect(mgr.hasUnsettledTopicWork('t')).toBe(true)
      expect(conversationCompletedEvents).toEqual([])
    })

    it('clears awaiting-approval when a tool-output chunk resolves the approval before terminal', async () => {
      startSingle(mgr, {
        topicId: 't',
        modelId: 'p::m',
        request: req('t'),
        listeners: [new FakeListener('l:t')]
      })

      // Approval request records the pending toolCallId and flips pending → streaming.
      mgr.onChunk('t', 'p::m', { type: 'tool-approval-request' } as UIMessageChunk)
      expect(statusSequence('t')).toEqual(['pending', 'streaming'])

      // The tool output for the same call clears that toolCallId from the pending set.
      mgr.onChunk('t', 'p::m', { type: 'tool-output-available' } as UIMessageChunk)

      // resolveTerminalStatus no longer finds a paused exec, so the terminal status is `done`,
      // NOT stuck on `awaiting-approval`. The extra 'streaming' write is the approval-resolution
      // rebroadcast that drops the awaiting-approval anchor for cross-window consumers.
      await mgr.onExecutionDone('t', 'p::m')
      expect(statusSequence('t')).toEqual(['pending', 'streaming', 'streaming', 'done'])
      expect(mgr.inspect('t')!.status).toBe('done')
      expect(mgr.inspect('t')!.status).not.toBe('awaiting-approval')
    })

    it('keeps awaiting-approval when a sibling tool resolves while another approval is still pending', async () => {
      startSingle(mgr, {
        topicId: 't',
        modelId: 'p::m',
        request: req('t'),
        listeners: [new FakeListener('l:t')]
      })

      // One tool is awaiting approval; a parallel tool is still running.
      mgr.onChunk('t', 'p::m', { type: 'tool-approval-request', toolCallId: 'call-approve' } as UIMessageChunk)
      // The sibling's output clears only its own toolCallId — the pending approval must survive
      // (pre-fix this single boolean was cleared by any tool-output and the topic settled to `done`).
      mgr.onChunk('t', 'p::m', { type: 'tool-output-available', toolCallId: 'call-other' } as UIMessageChunk)

      await mgr.onExecutionDone('t', 'p::m')
      expect(mgr.inspect('t')!.status).toBe('awaiting-approval')
    })

    // ── Teardown clears the awaiting-approval flag (no manager-side settle) ──
    //
    // A turn torn down (paused/errored) while a tool is `approval-requested`
    // gets no `tool-output-*` to clear it. The manager only clears the pending-approval
    // set so the status resolves to plain aborted/error and the `awaitingApprovalAnchors`
    // anchor drops; the dangling tool part is terminalized to `output-error` by
    // `finalizeInterruptedParts` (persistence already, re-attach below) — NOT by
    // the manager minting a chunk or rewriting `finalMessage`.

    /** Drive a `tool-approval-request` so the exec is awaiting approval; return the private exec. */
    const startAwaitingApproval = (topicId: string, modelId: UniqueModelId) => {
      mgr.onChunk(topicId, modelId, { type: 'tool-approval-request' } as UIMessageChunk)
      return (mgr as any).activeStreams.get(topicId).executions.get(modelId)
    }

    const anchorsOf = (topicId: string) =>
      (sharedCacheStore.get(`topic.stream.statuses.${topicId}`) as { awaitingApprovalAnchors?: unknown[] } | undefined)
        ?.awaitingApprovalAnchors ?? []

    it('onExecutionPaused while awaiting approval clears the flag → status aborted, anchor dropped, no minted chunk', async () => {
      const listener = new FakeListener('l:t')
      startSingle(mgr, { topicId: 't', modelId: 'p::m', request: req('t'), listeners: [listener] })

      const exec = startAwaitingApproval('t', 'p::m')
      exec.status = 'aborted'
      await mgr.onExecutionPaused('t', 'p::m')

      expect(mgr.inspect('t')!.status).toBe('aborted')
      expect(anchorsOf('t')).toEqual([])
      // The manager does not fabricate a settle chunk — finalize owns that.
      expect(listener.chunks.some((c) => c.type === 'tool-output-denied' || c.type === 'tool-output-error')).toBe(false)
    })

    it('onExecutionError while awaiting approval clears the flag → status error, anchor dropped', async () => {
      const listener = new FakeListener('l:t')
      startSingle(mgr, { topicId: 't', modelId: 'p::m', request: req('t'), listeners: [listener] })

      startAwaitingApproval('t', 'p::m')
      await mgr.onExecutionError('t', 'p::m', error('boom'))

      expect(mgr.inspect('t')!.status).toBe('error')
      expect(anchorsOf('t')).toEqual([])
    })

    it('drops the anchor from the shared cache when the paused execution has a live sibling (topic stays live)', async () => {
      // Multi-model: the topic never reaches the terminal lifecycle while a sibling streams, so the
      // cleared approval set must be rebroadcast by the cleanup path itself — otherwise the session
      // list badge keeps showing a stale "awaiting approval".
      mgr.send({
        topicId: 't',
        models: [
          { modelId: 'p::m', request: req('t') },
          { modelId: 'p::m2', request: req('t') }
        ],
        listeners: [new FakeListener('l:t')]
      })
      // Keep the sibling visibly live.
      mgr.onChunk('t', 'p::m2', chunk('sibling'))

      const exec = startAwaitingApproval('t', 'p::m')
      expect(anchorsOf('t')).toHaveLength(1)

      exec.status = 'aborted'
      await mgr.onExecutionPaused('t', 'p::m')

      expect(mgr.inspect('t')!.status).toBe('streaming')
      expect(anchorsOf('t')).toEqual([])
    })

    it('drops the anchor from the shared cache when the errored execution has a live sibling (topic stays live)', async () => {
      mgr.send({
        topicId: 't',
        models: [
          { modelId: 'p::m', request: req('t') },
          { modelId: 'p::m2', request: req('t') }
        ],
        listeners: [new FakeListener('l:t')]
      })
      mgr.onChunk('t', 'p::m2', chunk('sibling'))

      startAwaitingApproval('t', 'p::m')
      expect(anchorsOf('t')).toHaveLength(1)

      await mgr.onExecutionError('t', 'p::m', error('boom'))

      expect(mgr.inspect('t')!.status).toBe('streaming')
      expect(anchorsOf('t')).toEqual([])
    })

    it('onExecutionDone while awaiting approval keeps awaiting-approval (MCP continue)', async () => {
      const listener = new FakeListener('l:t')
      startSingle(mgr, { topicId: 't', modelId: 'p::m', request: req('t'), listeners: [listener] })

      startAwaitingApproval('t', 'p::m')
      await mgr.onExecutionDone('t', 'p::m')

      expect(mgr.inspect('t')!.status).toBe('awaiting-approval')
      expect(anchorsOf('t')).toHaveLength(1)
    })

    it('multi-model: flips on first chunk from any execution and stays pending if an execution errors before any chunks', async () => {
      mgr.send({
        topicId: 't',
        models: [
          { modelId: 'p::a', request: req('t') },
          { modelId: 'p::b', request: req('t') }
        ],
        listeners: [new FakeListener('l:t')]
      })
      expect(statusSequence('t')).toEqual(['pending'])

      await mgr.onExecutionError('t', 'p::a', error('early'))
      // No spurious transition — topic still pending because B is live.
      expect(statusSequence('t')).toEqual(['pending'])
      expect(mgr.inspect('t')!.status).toBe('pending')

      mgr.onChunk('t', 'p::b', chunk('x'))
      expect(statusSequence('t')).toEqual(['pending', 'streaming'])
    })

    it('carries activeExecutions (with anchor message ids) in every status delta', async () => {
      mgr.send({
        topicId: 't',
        models: [
          { modelId: 'p::a', request: req('t') },
          { modelId: 'p::b', request: req('t') }
        ],
        listeners: [new FakeListener('l:t')]
      })

      const deltas = () =>
        statusWritesFor('t').map((entry) => ({
          status: entry?.status,
          executionIds: entry?.activeExecutions?.map((e) => e.executionId)
        }))

      // On send all executions are launched → both listed as active.
      expect(deltas()).toEqual([{ status: 'pending', executionIds: ['p::a', 'p::b'] }])

      // Per-execution terminals that don't take the topic terminal do NOT
      // re-write (topic still live; `onChunk` is the only path from
      // `pending` → `streaming` that writes).
      await mgr.onExecutionError('t', 'p::a', error('boom'))
      expect(deltas()).toHaveLength(1)

      // First chunk flips topic → 'streaming'. `collectActiveExecutions`
      // filters by `exec.status === 'streaming'`, so p::a (now 'error') is
      // dropped from the list.
      mgr.onChunk('t', 'p::b', chunk('x'))
      expect(deltas().at(-1)).toEqual({ status: 'streaming', executionIds: ['p::b'] })

      // B completes: topic terminal. Since A had errored, topic status is
      // 'error'. All execs are terminal → empty list.
      const deltasBeforeCleanup = deltas().length
      await mgr.onExecutionDone('t', 'p::b')
      expect(deltas().at(-1)).toEqual({ status: 'error', executionIds: [] })

      // Grace-period cleanup is silent.
      vi.advanceTimersByTime(31_000)
      expect(deltas().length).toBe(deltasBeforeCleanup + 1)
    })
  })

  describe('empty-turn downgrade propagation (P2)', () => {
    it('propagates PersistenceListener empty-turn downgrade as onError, marks execution error, and fires unsuccessful event', async () => {
      const observer = new FakeListener('observer')
      const unsuccessful = vi.fn()
      const dispose = mgr.onConversationUnsuccessful(unsuccessful)
      const persisted: PersistAssistantInput[] = []
      const persistence = new PersistenceListener({
        topicId: 'empty-turn',
        modelId: 'provider-a::model-a',
        backend: {
          kind: 'sqlite',
          canPersistEmptyTerminal: true,
          persistAssistant: (input) => {
            persisted.push(input)
            return { messageId: 'assistant-empty' }
          }
        },
        onPersistFailed: vi.fn()
      })

      startSingle(mgr, {
        topicId: 'empty-turn',
        modelId: 'provider-a::model-a',
        request: req('empty-turn'),
        listeners: [persistence, observer],
        isPersistentConversation: true
      })

      await mgr.onExecutionDone('empty-turn', 'provider-a::model-a')
      dispose.dispose()

      expect(persisted).toHaveLength(1)
      expect(persisted[0].status).toBe('error')
      expect(observer.doneResults).toEqual([])
      expect(observer.errorResults).toHaveLength(1)
      expect(observer.errorResults[0].error).toMatchObject({
        i18nKey: 'turn.no_content',
        errorSource: 'local'
      })
      expect(observer.errorResults[0].isTopicDone).toBe(true)
      expect(mgr.inspect('empty-turn')?.status).toBe('error')
      expect(mgr.inspect('empty-turn')?.executions[0].status).toBe('error')
      expect(unsuccessful).toHaveBeenCalledWith(
        expect.objectContaining({
          topicId: 'empty-turn',
          status: 'failed'
        })
      )
    })
  })
})
