import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ServiceTierSelection } from '@shared/data/types/model'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import type { AiStreamManager } from '../../AiStreamManager'
import type { StreamListener } from '../../types'
import type { MainDispatchRequest } from '../dispatch'

// Records the relative order of the steps we care about (prepareDispatch / enqueue / send).
const order: string[] = []
// Captures the `hasLiveStream` flag the provider receives in its ctx arg.
let preparedWithCtx: { hasLiveStream: boolean } | undefined

const mocks = vi.hoisted(() => ({
  agentCanHandle: vi.fn<(topicId: string) => boolean>(),
  agentPrepare: vi.fn(),
  temporaryCanHandle: vi.fn<(topicId: string) => boolean>(),
  temporaryPrepare: vi.fn(),
  isWorkspaceErr: vi.fn<(error: unknown) => boolean>()
}))

vi.mock('../AgentChatContextProvider', () => ({
  agentChatContextProvider: {
    name: 'agent',
    isPersistentConversation: true,
    canHandle: mocks.agentCanHandle,
    prepareDispatch: mocks.agentPrepare
  }
}))
vi.mock('../TemporaryChatContextProvider', () => ({
  temporaryChatContextProvider: {
    name: 'temporary',
    isPersistentConversation: false,
    canHandle: mocks.temporaryCanHandle,
    prepareDispatch: mocks.temporaryPrepare
  }
}))
vi.mock('../../../runtime/agentSessionWorkspace', () => ({
  isAgentSessionWorkspaceError: mocks.isWorkspaceErr
}))

const { dispatchStreamRequest } = await import('../dispatch')

function makeSubscriber(): StreamListener {
  return { id: 'wc:1', onChunk: vi.fn(), onDone: vi.fn(), onPaused: vi.fn(), onError: vi.fn(), isAlive: () => true }
}

function makeManager(live: boolean): AiStreamManager {
  return {
    hasLiveStream: vi.fn(() => live),
    inspect: vi.fn(() => undefined),
    enqueuePendingSteer: vi.fn(() => order.push('enqueuePendingSteer')),
    send: vi.fn(() => {
      order.push('send')
      return { mode: live ? ('injected' as const) : ('started' as const), activeExecutions: [] }
    })
  } as unknown as AiStreamManager
}

/** `inject: true` mirrors an agent-session follow-up inject — no models. */
function wirePrepare(
  spy: typeof mocks.agentPrepare,
  topicId: string,
  opts: {
    inject: boolean
    steer?: boolean
    reasoningEffort?: ReasoningEffortOption
    serviceTier?: ServiceTierSelection
    fastMode?: boolean
  }
) {
  spy.mockImplementation((_subscriber: StreamListener, _req: MainDispatchRequest, ctx: { hasLiveStream: boolean }) => {
    order.push('prepareDispatch')
    preparedWithCtx = ctx
    return Promise.resolve({
      topicId,
      models: opts.inject ? [] : [{ modelId: 'p::m', request: {} }],
      listeners: [] as StreamListener[],
      // Only the persistent steer branch sets this explicit marker; the dispatcher enqueues off it.
      // Agent-session injects deliberately leave it unset (the runtime owns their follow-ups).
      pendingSteerUserMessageId: opts.steer ? 'u1' : undefined,
      pendingSteerReasoningEffort: opts.reasoningEffort,
      pendingSteerServiceTier: opts.serviceTier,
      pendingSteerFastMode: opts.fastMode
    })
  })
}

const chatReq = (topicId: string): MainDispatchRequest =>
  ({ topicId, trigger: 'submit-message', userMessageParts: [] }) as unknown as MainDispatchRequest

beforeEach(() => {
  order.length = 0
  preparedWithCtx = undefined
  vi.clearAllMocks()
  mocks.agentCanHandle.mockReturnValue(false)
  mocks.temporaryCanHandle.mockReturnValue(false)
  mocks.isWorkspaceErr.mockReturnValue(false)
})

describe('dispatchStreamRequest', () => {
  it('snapshots temporary ownership at admission', async () => {
    mocks.temporaryCanHandle.mockReturnValue(true)
    wirePrepare(mocks.temporaryPrepare, 'temporary-1', { inject: false })
    const manager = makeManager(false)

    await dispatchStreamRequest(manager, makeSubscriber(), chatReq('temporary-1'))

    expect(manager.send).toHaveBeenCalledWith(expect.objectContaining({ isPersistentConversation: false }))
    expect(order).toEqual(['prepareDispatch', 'send'])
    expect(preparedWithCtx).toEqual({ hasLiveStream: false })
  })

  it('snapshots persistent ownership for agent-session topics and never enqueues a chat steer', async () => {
    mocks.agentCanHandle.mockReturnValue(true)
    wirePrepare(mocks.agentPrepare, 'agent-session:s1', { inject: true })
    const manager = makeManager(true)

    await dispatchStreamRequest(manager, makeSubscriber(), chatReq('agent-session:s1'))

    expect(manager.send).toHaveBeenCalledWith(expect.objectContaining({ isPersistentConversation: true }))
    expect(manager.enqueuePendingSteer).not.toHaveBeenCalled()
    expect(order).toEqual(['prepareDispatch', 'send'])
    expect(preparedWithCtx).toEqual({ hasLiveStream: true })
  })

  // stream-context-1: the workspace-blocked branch was uncovered (the only test stubbed
  // isAgentSessionWorkspaceError to always-false).
  it('returns mode:blocked without sending when prepareDispatch throws a workspace error', async () => {
    mocks.agentCanHandle.mockReturnValue(true)
    mocks.isWorkspaceErr.mockReturnValue(true)
    mocks.agentPrepare.mockRejectedValue(new Error('workspace missing'))
    const manager = makeManager(true)

    const result = await dispatchStreamRequest(manager, makeSubscriber(), chatReq('agent-session:s1'))

    expect(result).toMatchObject({
      mode: 'blocked',
      reason: 'agent-session-workspace',
      message: 'workspace missing'
    })
    expect(manager.send).not.toHaveBeenCalled()
  })

  it('rethrows a non-workspace prepareDispatch error and does not send', async () => {
    mocks.agentCanHandle.mockReturnValue(true)
    mocks.isWorkspaceErr.mockReturnValue(false)
    mocks.agentPrepare.mockRejectedValue(new Error('boom'))
    const manager = makeManager(true)

    await expect(dispatchStreamRequest(manager, makeSubscriber(), chatReq('agent-session:s1'))).rejects.toThrow('boom')
    expect(manager.send).not.toHaveBeenCalled()
  })

  it('validates multi-model placeholders before sending', async () => {
    mocks.temporaryCanHandle.mockReturnValue(true)
    mocks.temporaryPrepare.mockResolvedValue({
      topicId: 'topic-3',
      models: [
        { modelId: 'p::m1', request: { messageId: 'assistant-1' } },
        { modelId: 'p::m2', request: {} }
      ],
      listeners: [] as StreamListener[],
      reservedMessages: [{ id: 'assistant-1', role: 'assistant', parts: [] }]
    })
    const manager = makeManager(false)

    await expect(dispatchStreamRequest(manager, makeSubscriber(), chatReq('topic-3'))).rejects.toThrow(
      'Multi-model dispatch produced 1 assistant reservations for 2 models'
    )
    expect(manager.send).not.toHaveBeenCalled()
  })

  it('throws when no ChatContextProvider matches the topicId', async () => {
    const manager = makeManager(false)
    await expect(dispatchStreamRequest(manager, makeSubscriber(), chatReq('unknown-topic'))).rejects.toThrow(
      'No ChatContextProvider can handle topicId: unknown-topic'
    )
    expect(manager.send).not.toHaveBeenCalled()
  })
})
