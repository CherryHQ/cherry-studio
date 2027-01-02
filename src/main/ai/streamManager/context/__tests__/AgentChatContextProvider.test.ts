import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AgentSessionEditError } from '@data/services/AgentSessionEditError'
import type { CherryMessagePart } from '@shared/data/types/message'
import { createChannelContextPart } from '@shared/data/types/uiParts'

import { stripChannelContextParts } from '../../../../utils/channelContextParts'
import type { StreamListener } from '../../types'
import type { MainDispatchRequest } from '../dispatch'

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
  getSession: vi.fn(),
  ensureTraceIdTx: vi.fn(),
  getAgent: vi.fn(),
  getProvider: vi.fn(() => ({ isEnabled: true })),
  getModel: vi.fn(() => ({ isEnabled: true })),
  captureHead: vi.fn(),
  branchTip: vi.fn(),
  getAgentSessionHead: vi.fn(),
  saveMessage: vi.fn(),
  saveMessagesTx: vi.fn(),
  hasSessionMessages: vi.fn(),
  maybeRenameAgentSessionFromFirstUserMessage: vi.fn(),
  maybeRenameAgentSession: vi.fn(),
  applicationGet: vi.fn(),
  runtimeBeginTurn: vi.fn(),
  runtimeEnqueueUserMessage: vi.fn(),
  runtimeIsSessionBusy: vi.fn(),
  runtimeAssertWritable: vi.fn(),
  runtimeAssertSessionEditable: vi.fn(),
  runtimeEditSession: vi.fn(),
  runtimeValidateSession: vi.fn(),
  stampMessageContextTx: vi.fn(),
  reserveClaudeBranchTx: vi.fn(),
  reserveDurableBranchTx: vi.fn(),
  resolveTargetAgentRuntime: vi.fn(),
  reserveLocalBranchTx: vi.fn(),
  getModelNames: vi.fn(() => new Map<string, string>())
}))

vi.mock('../../../runtime/claudeCode/claudeContext', () => ({ reserveClaudeBranchTx: vi.fn() }))
vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: { getById: mocks.getSession, ensureTraceIdTx: mocks.ensureTraceIdTx }
}))

vi.mock('@data/services/agentSessionMessageTree', () => ({ getAgentSessionHead: () => mocks.captureHead() }))
vi.mock('@main/ai/runtime/claudeCode', () => ({ reserveClaudeBranchTx: mocks.reserveClaudeBranchTx }))
vi.mock('@main/ai/agentSession/sessionTransition', () => ({
  resolveTargetAgentRuntime: mocks.resolveTargetAgentRuntime
}))
vi.mock('@main/ai/runtime/piDurable/durableContext', () => ({ reserveDurableBranchTx: mocks.reserveDurableBranchTx }))
vi.mock('@main/ai/agentSession/localContext', () => ({ reserveLocalBranchTx: mocks.reserveLocalBranchTx }))

vi.mock('@data/services/AgentService', () => ({
  agentService: { getAgent: mocks.getAgent }
}))

vi.mock('@data/services/agentSessionMessageTree', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAgentSessionHead: mocks.getAgentSessionHead
}))

vi.mock('@data/services/AgentSessionMessageService', () => ({
  AgentSessionDeliveryRoutingError: class extends Error {
    constructor(
      readonly code: string,
      message: string
    ) {
      super(message)
    }
  },
  agentSessionMessageService: {
    captureHead: mocks.captureHead,
    branchTip: mocks.branchTip,
    saveMessage: mocks.saveMessage,
    saveMessagesTx: mocks.saveMessagesTx,
    hasSessionMessages: mocks.hasSessionMessages,
    stampMessageContextTx: mocks.stampMessageContextTx
  }
}))

vi.mock('@main/services/TopicNamingService', () => ({
  topicNamingService: {
    maybeRenameAgentSessionFromFirstUserMessage: mocks.maybeRenameAgentSessionFromFirstUserMessage,
    maybeRenameAgentSession: mocks.maybeRenameAgentSession
  }
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: { getNamesByUniqueIdsTx: () => mocks.getModelNames(), getByKey: mocks.getModel }
}))
vi.mock('@data/services/ProviderService', () => ({ providerService: { getByProviderId: mocks.getProvider } }))

vi.mock('@application', () => ({
  application: { get: mocks.applicationGet, isReady: () => true }
}))

const { AgentChatContextProvider } = await import('../AgentChatContextProvider')
const { runtimeDriverRegistry } = await import('../../../runtime/registry')

function makeSubscriber(id = 'wc:1:agent-session:session-1'): StreamListener {
  return {
    id,
    onChunk: vi.fn(),
    onDone: vi.fn(),
    onPaused: vi.fn(),
    onError: vi.fn(),
    isAlive: () => true
  }
}

function openReq(overrides: Partial<MainDispatchRequest> = {}): MainDispatchRequest {
  return {
    topicId: 'agent-session:session-1',
    trigger: 'submit-message',
    userMessageParts: [{ type: 'text', text: 'hello' }],
    ...overrides
  } as MainDispatchRequest
}

describe('AgentChatContextProvider', () => {
  let provider: InstanceType<typeof AgentChatContextProvider>
  // What the in-transaction, version-checked edit snapshot hands the persist callback.
  let storedEditParts: CherryMessagePart[]

  beforeEach(() => {
    provider = new AgentChatContextProvider()

    vi.clearAllMocks()
    runtimeDriverRegistry.clearForTest()
    runtimeDriverRegistry.register({
      type: 'claude-code',
      connect: vi.fn(),
      validateSession: mocks.runtimeValidateSession
    })
    mocks.getSession.mockReturnValue({ id: 'session-1', agentId: 'agent-1', workspace: { path: '/tmp' } })
    mocks.ensureTraceIdTx.mockReturnValue('a'.repeat(32))
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      name: 'My Agent',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      modelName: 'Claude Sonnet'
    })
    mocks.saveMessage.mockImplementation(({ sessionId, message }) => ({
      id: message.id,
      sessionId,
      role: message.role,
      data: message.data,
      searchableText: '',
      status: message.status ?? 'success',
      modelId: message.modelId ?? null,
      messageSnapshot: message.messageSnapshot ?? null,
      stats: message.stats ?? null,
      runtimeResumeToken: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }))
    mocks.saveMessagesTx.mockImplementation((_tx, { sessionId, messages }) =>
      messages.map((message) => ({
        id: message.id,
        sessionId,
        role: message.role,
        data: message.data,
        searchableText: '',
        status: message.status ?? 'success',
        modelId: message.modelId ?? null,
        messageSnapshot: message.messageSnapshot ?? null,
        stats: message.stats ?? null,
        runtimeResumeToken: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }))
    )
    mocks.hasSessionMessages.mockReturnValue(false)
    mocks.captureHead.mockReturnValue('branch-head')
    mocks.getAgentSessionHead.mockReturnValue('branch-head')
    mocks.branchTip.mockImplementation((_sessionId, messageId) => messageId)
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'WindowManager') return { broadcast: mocks.broadcast }
      if (name === 'AgentSessionRuntimeService') {
        return {
          prepareBranch: async () => {},
          isSlashCommandPending: () => false,
          beginTurn: mocks.runtimeBeginTurn,
          enqueueUserMessage: mocks.runtimeEnqueueUserMessage,
          getSessionBusyState: (sessionId: string) =>
            mocks.runtimeIsSessionBusy(sessionId)
              ? { busy: true, reason: 'foreground_busy' as const }
              : { busy: false as const },
          isSessionBusy: mocks.runtimeIsSessionBusy,
          assertSessionWritable: mocks.runtimeAssertWritable,
          assertSessionEditable: mocks.runtimeAssertSessionEditable,
          editSession: mocks.runtimeEditSession
        }
      }
      if (name === 'DbService') return { getDb: () => ({}), withWriteTx: (fn) => fn({}) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.runtimeBeginTurn.mockReturnValue({
      listeners: [makeSubscriber('runtime:persistence'), makeSubscriber('runtime:terminal')],
      turnId: 'turn-1'
    })
    mocks.runtimeValidateSession.mockResolvedValue(undefined)
    mocks.runtimeIsSessionBusy.mockReturnValue(false)
    storedEditParts = []
    mocks.runtimeEditSession.mockImplementation(async (_sessionId, _target, fn) =>
      fn({}, 'native-session-1', undefined, undefined, undefined, storedEditParts)
    )
    // clearAllMocks preserves return values: re-seed the name map so override
    // tests can't leak state into later cases.
    mocks.getModelNames.mockReturnValue(new Map())
    mocks.resolveTargetAgentRuntime.mockResolvedValue({ kind: 'claude-code', claudeConfigDir: '/test/.claude' })
  })

  it('keeps the captured branch when the user changes selection during validation', async () => {
    const validation = Promise.withResolvers<void>()
    mocks.runtimeValidateSession.mockReturnValueOnce(validation.promise)
    const dispatch = provider.prepareDispatch(makeSubscriber(), openReq())
    mocks.captureHead.mockReturnValue('other-branch')
    validation.resolve()
    const prepared = await dispatch
    expect(prepared.reservedMessages?.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(mocks.saveMessagesTx.mock.calls[0][1].parentId).toBe('branch-head')
  })

  it.each([false, true])('rejects a stale append instead of creating an un-forked sibling (busy: %s)', async (busy) => {
    const validation = Promise.withResolvers<void>()
    mocks.runtimeValidateSession.mockReturnValueOnce(validation.promise)
    mocks.runtimeIsSessionBusy.mockReturnValue(busy)
    const dispatch = provider.prepareDispatch(makeSubscriber(), openReq())
    mocks.branchTip.mockReturnValue('newly-appended-message')
    validation.resolve()
    await expect(dispatch).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })
    expect(mocks.saveMessage).not.toHaveBeenCalled()
    expect(mocks.saveMessagesTx).not.toHaveBeenCalled()
  })

  it.each(['busy', 'close_failed'] as const)(
    'rejects ordinary sends before persistence while edit state is %s',
    async (reason) => {
      mocks.runtimeAssertWritable.mockImplementationOnce(() => {
        throw new AgentSessionEditError(reason)
      })
      await expect(provider.prepareDispatch(makeSubscriber(), openReq())).rejects.toMatchObject({ reason })
      expect(mocks.saveMessage).not.toHaveBeenCalled()
      expect(mocks.saveMessagesTx).not.toHaveBeenCalled()
    }
  )

  it('snapshots the agent avatar identity instead of its URL', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      name: 'My Agent',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      modelName: 'Claude Sonnet',
      configuration: { avatar: '🌟' },
      avatarFileId: 'file-1',
      avatarSrc: 'file:///avatar.webp'
    })
    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq())
    const snapshot = prepared.reservedMessages?.find((message) => message.role === 'assistant')?.metadata
      ?.messageSnapshot
    expect(snapshot).toMatchObject({ emoji: '🌟', avatarFileId: 'file-1' })
    expect(JSON.stringify(snapshot)).not.toContain('file:///avatar.webp')
  })

  it('prepares fresh agent-session dispatch through the long-lived runtime service', async () => {
    const subscriber = makeSubscriber()
    mocks.runtimeIsSessionBusy.mockReturnValue(false)

    const prepared = await provider.prepareDispatch(subscriber, openReq())

    expect(mocks.runtimeValidateSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'session-1', workspace: { path: '/tmp' } }),
      { useAgentDefaultModel: false }
    )
    expect(mocks.broadcast.mock.calls.flatMap(([, effects]) => effects)).toContainEqual({
      endpoint: '/agent-sessions/:sessionId/messages',
      kind: 'membership',
      routeParams: { sessionId: 'session-1' },
      entityIds: prepared.reservedMessages!.map(({ id }) => id)
    })
    expect(mocks.saveMessagesTx).toHaveBeenCalledOnce()
    expect(mocks.saveMessage).not.toHaveBeenCalled()
    expect(provider.isPersistentConversation).toBe(true)
    const savedMessages = mocks.saveMessagesTx.mock.calls[0][1].messages
    expect(savedMessages[1]).toMatchObject({
      role: 'assistant',
      modelId: 'anthropic::claude-sonnet'
    })
    expect(prepared.models).toHaveLength(1)
    expect(prepared.models[0].modelId).toBe('anthropic::claude-sonnet')
    expect(prepared.models[0].request.runtime).toEqual({
      kind: 'agent-session',
      sessionId: 'session-1',
      turnId: 'turn-1'
    })
    expect(prepared.models[0].request.messages).toEqual([
      { id: expect.any(String), role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      { id: expect.any(String), role: 'assistant', parts: [] }
    ])
    expect(prepared.models[0].request.messageId).toBe(prepared.models[0].request.messages?.[1]?.id)
    expect(prepared.reservedMessages).toEqual([
      expect.objectContaining({ id: prepared.models[0].request.messages?.[0]?.id, role: 'user' }),
      expect.objectContaining({
        id: prepared.models[0].request.messageId,
        role: 'assistant',
        metadata: expect.objectContaining({
          status: 'pending',
          modelId: 'anthropic::claude-sonnet',
          messageSnapshot: {
            id: 'agent-1',
            name: 'My Agent',
            emoji: '🤖',
            model: { id: 'claude-sonnet', name: 'Claude Sonnet', provider: 'anthropic' }
          }
        })
      })
    ])
    expect(mocks.runtimeBeginTurn).toHaveBeenCalledWith({
      sessionId: 'session-1',
      topicId: 'agent-session:session-1',
      agentId: 'agent-1',
      agentType: 'claude-code',
      modelId: 'anthropic::claude-sonnet',
      reasoningEffort: 'default',
      serviceTier: 'standard',
      assistantMessageId: prepared.models[0].request.messageId,
      userMessage: expect.objectContaining({
        id: prepared.reservedMessages?.find((message) => message.role === 'user')?.id,
        role: 'user',
        sessionId: 'session-1'
      }),
      headless: false,
      traceId: 'a'.repeat(32),
      messageSnapshot: {
        id: 'agent-1',
        name: 'My Agent',
        emoji: '🤖',
        model: { id: 'claude-sonnet', name: 'Claude Sonnet', provider: 'anthropic' }
      },
      shouldAutoName: true
    })
    expect(prepared.listeners).toEqual([
      subscriber,
      expect.objectContaining({ id: 'runtime:persistence' }),
      expect.objectContaining({ id: 'runtime:terminal' })
    ])
  })

  it('preserves typed workspace validation errors for the dispatch boundary', async () => {
    const workspaceError = Object.assign(new Error('workspace is unavailable'), {
      name: 'AgentSessionWorkspaceError',
      retryable: true
    })
    mocks.runtimeValidateSession.mockRejectedValue(workspaceError)

    await expect(provider.validateDispatch(openReq())).rejects.toBe(workspaceError)
  })

  it('prepares live inject without creating a new runtime turn or assistant placeholder', async () => {
    const subscriber = makeSubscriber()
    mocks.runtimeIsSessionBusy.mockReturnValue(true)

    const prepared = await provider.prepareDispatch(subscriber, openReq())

    expect(mocks.saveMessage).toHaveBeenCalledOnce()
    expect(mocks.saveMessagesTx).not.toHaveBeenCalled()
    expect(mocks.runtimeBeginTurn).not.toHaveBeenCalled()
    expect(mocks.runtimeEnqueueUserMessage).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ role: 'user', sessionId: 'session-1' }),
      {
        headless: false,
        messageSnapshot: {
          id: 'agent-1',
          name: 'My Agent',
          emoji: '🤖',
          model: { id: 'claude-sonnet', name: 'Claude Sonnet', provider: 'anthropic' }
        },
        reasoningEffort: 'default',
        serviceTier: 'standard'
      }
    )
    expect(prepared.models).toEqual([])
    const userMessageId = prepared.reservedMessages?.find((message) => message.role === 'user')?.id
    expect(userMessageId).toEqual(expect.any(String))
    expect(prepared.reservedMessages).toEqual([
      expect.objectContaining({
        id: userMessageId,
        role: 'user',
        parts: [{ type: 'text', text: 'hello' }]
      })
    ])
    expect(prepared.listeners).toEqual([subscriber])
  })

  it('rejects a late busy transition when the caller requires an idle session', async () => {
    mocks.runtimeIsSessionBusy.mockReturnValue(true)

    await expect(
      provider.prepareDispatch(makeSubscriber(), openReq(), {
        hasLiveStream: false,
        requireIdle: true,
        expectedAgentId: 'agent-1'
      })
    ).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })

    expect(mocks.saveMessage).not.toHaveBeenCalled()
    expect(mocks.saveMessagesTx).not.toHaveBeenCalled()
    expect(mocks.runtimeEnqueueUserMessage).not.toHaveBeenCalled()
  })

  it('limits task authority to headless dispatches, including busy follow-ups', async () => {
    const authority = { autoApproveHeadlessTools: true, trustedNotifyChannels: [] }
    await provider.prepareAgentSessionDispatch(makeSubscriber(), openReq(), authority)
    expect(mocks.runtimeBeginTurn.mock.calls[0][0]).not.toHaveProperty('autoApproveHeadlessTools')
    const req = openReq({ headless: true })
    await provider.prepareAgentSessionDispatch(makeSubscriber(), req, authority)
    expect(mocks.runtimeBeginTurn).toHaveBeenLastCalledWith(expect.objectContaining({ autoApproveHeadlessTools: true }))
    mocks.runtimeIsSessionBusy.mockReturnValue(true)
    await provider.prepareAgentSessionDispatch(makeSubscriber(), req, authority)
    expect(mocks.runtimeEnqueueUserMessage).toHaveBeenCalledWith(
      'session-1',
      expect.anything(),
      expect.objectContaining({ autoApproveHeadlessTools: true })
    )
  })

  it('runs a channel turn and its busy follow-up in the mode stored on the channel', async () => {
    const authority = { permissionModeOverride: 'default' as const }
    const req = openReq({ headless: true })
    await provider.prepareAgentSessionDispatch(makeSubscriber(), req, authority)
    expect(mocks.runtimeBeginTurn).toHaveBeenCalledWith(expect.objectContaining(authority))

    mocks.runtimeIsSessionBusy.mockReturnValue(true)
    await provider.prepareAgentSessionDispatch(makeSubscriber(), req, authority)
    expect(mocks.runtimeEnqueueUserMessage).toHaveBeenCalledWith(
      'session-1',
      expect.anything(),
      expect.objectContaining(authority)
    )
  })

  it('forwards headless to the runtime when busy dispatch enqueues a follow-up', async () => {
    const subscriber = makeSubscriber()
    mocks.runtimeIsSessionBusy.mockReturnValue(true)

    await provider.prepareDispatch(subscriber, openReq({ headless: true }))

    expect(mocks.runtimeEnqueueUserMessage).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ role: 'user', sessionId: 'session-1' }),
      {
        headless: true,
        messageSnapshot: {
          id: 'agent-1',
          name: 'My Agent',
          emoji: '🤖',
          model: { id: 'claude-sonnet', name: 'Claude Sonnet', provider: 'anthropic' }
        },
        reasoningEffort: 'default',
        serviceTier: 'standard'
      }
    )
  })

  // Without it, a busy Enter in a Pi Durable session would steer the running turn.
  it('forwards the follow-up intent when busy dispatch enqueues a message', async () => {
    mocks.runtimeIsSessionBusy.mockReturnValue(true)

    await provider.prepareDispatch(makeSubscriber(), openReq({ followUp: true }))

    expect(mocks.runtimeEnqueueUserMessage).toHaveBeenCalledWith(
      'session-1',
      expect.anything(),
      expect.objectContaining({ followUp: true })
    )
  })

  it.each([
    ['an explicit empty recipient set', [] as const, []],
    ['an explicit recipient set', [{ id: 'ch1', type: 'telegram' }] as const, [{ id: 'ch1', type: 'telegram' }]],
    ['an omitted recipient set', undefined, undefined]
  ])('forwards %s to the runtime for both a fresh turn and a busy follow-up', async (_label, requested, expected) => {
    await provider.prepareAgentSessionDispatch(makeSubscriber(), openReq(), { trustedNotifyChannels: requested })
    expect(mocks.runtimeBeginTurn).toHaveBeenCalledWith(expect.objectContaining({ trustedNotifyChannels: expected }))

    mocks.runtimeIsSessionBusy.mockReturnValue(true)
    await provider.prepareAgentSessionDispatch(makeSubscriber(), openReq(), { trustedNotifyChannels: requested })
    expect(mocks.runtimeEnqueueUserMessage).toHaveBeenCalledWith(
      'session-1',
      expect.anything(),
      expect.objectContaining({ trustedNotifyChannels: expected })
    )
  })

  it('uses persisted Agent turn controls when the request does not override them', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      name: 'My Agent',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      modelName: 'Claude Sonnet',
      configuration: { reasoning_effort: 'high', service_tier: 'flex' }
    })

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq())

    expect(mocks.runtimeBeginTurn).toHaveBeenCalledWith(
      expect.objectContaining({ reasoningEffort: 'high', serviceTier: 'flex' })
    )
    expect(prepared.models[0].request.reasoningEffort).toBe('high')
    expect(prepared.models[0].request.serviceTier).toBe('flex')
  })

  it('prefers explicit request turn controls over persisted Agent defaults', async () => {
    mocks.runtimeIsSessionBusy.mockReturnValue(true)
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      name: 'My Agent',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      modelName: 'Claude Sonnet',
      configuration: { reasoning_effort: 'high', service_tier: 'flex' }
    })

    await provider.prepareDispatch(makeSubscriber(), openReq({ reasoningEffort: 'low', serviceTier: 'fast' }))

    expect(mocks.runtimeEnqueueUserMessage).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ role: 'user' }),
      expect.objectContaining({ reasoningEffort: 'low', serviceTier: 'fast' })
    )
  })

  it.each([false, true])('rejects disabled Pi selections before reserving a turn (headless: %s)', async (headless) => {
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      connect: vi.fn(),
      validateSession: mocks.runtimeValidateSession
    })
    mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), type: 'pi-durable', model: 'ollama::gemma3:27b' })
    mocks.getSession.mockReturnValue({ ...mocks.getSession(), model: 'anthropic::claude-opus' })
    mocks.getProvider.mockReturnValueOnce({ isEnabled: headless })
    if (headless) mocks.getModel.mockReturnValueOnce({ isEnabled: false })

    await expect(provider.prepareDispatch(makeSubscriber(), openReq({ headless }))).rejects.toMatchObject({
      reason: headless ? 'AGENT_MODEL_DISABLED' : 'AGENT_PROVIDER_DISABLED'
    })
    expect(mocks.getProvider).toHaveBeenCalledWith(headless ? 'ollama' : 'anthropic')
    if (headless) expect(mocks.getModel).toHaveBeenCalledWith('ollama', 'gemma3:27b')
    expect(mocks.saveMessagesTx).not.toHaveBeenCalled()
  })

  it('prefers a per-session model override for interactive turns', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'anthropic::claude-opus',
      workspace: { path: '/tmp' }
    })
    mocks.getModelNames.mockReturnValue(new Map([['anthropic::claude-opus', 'Claude Opus']]))

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq())

    expect(prepared.models[0].modelId).toBe('anthropic::claude-opus')
    expect(mocks.runtimeBeginTurn).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'anthropic::claude-opus' }))
    expect(mocks.runtimeValidateSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'session-1' }), {
      useAgentDefaultModel: false
    })
  })

  it('keeps the retained source configDir for a native Claude edit after a provider switch', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'anthropic::claude-opus',
      workspace: { path: '/tmp' }
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      name: 'My Agent',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      modelName: 'Claude Sonnet',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    mocks.resolveTargetAgentRuntime.mockResolvedValueOnce({
      kind: 'claude-code',
      claudeConfigDir: '/api-key/.claude'
    })
    mocks.runtimeEditSession.mockImplementationOnce(async (_sessionId, _target, fn) =>
      fn({}, 'native-session', undefined, undefined, true)
    )

    await provider.prepareDispatch(makeSubscriber(), {
      ...openReq({ userMessageParts: [{ type: 'text', text: 'edited' }] }),
      trigger: 'edit-agent-message',
      editTarget: { messageId: 'msg-1', version: 'v1' }
    } as MainDispatchRequest)

    expect(mocks.reserveClaudeBranchTx).toHaveBeenCalledWith(
      {},
      'session-1',
      expect.any(String),
      'native-session',
      undefined,
      undefined
    )
  })

  it('reserves a rebuilt Claude edit in the resolved external CLI config directory', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'anthropic::claude-opus',
      workspace: { path: '/tmp' }
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      name: 'My Agent',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      modelName: 'Claude Sonnet',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    mocks.resolveTargetAgentRuntime.mockResolvedValueOnce({
      kind: 'claude-code',
      claudeConfigDir: '/Users/test/.claude'
    })
    mocks.runtimeEditSession.mockImplementationOnce(async (_sessionId, _target, fn) =>
      fn({}, 'native-session', undefined, undefined)
    )

    await provider.prepareDispatch(makeSubscriber(), {
      ...openReq({ userMessageParts: [{ type: 'text', text: 'edited' }] }),
      trigger: 'edit-agent-message',
      editTarget: { messageId: 'msg-1', version: 'v1' }
    } as MainDispatchRequest)

    expect(mocks.reserveClaudeBranchTx).toHaveBeenCalledWith(
      {},
      'session-1',
      expect.any(String),
      'native-session',
      undefined,
      '/Users/test/.claude'
    )
  })

  it('checks the agent default model when editing with a per-session override', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'anthropic::claude-opus',
      workspace: { path: '/tmp' }
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      name: 'My Agent',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      modelName: 'Claude Sonnet',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    mocks.getModelNames.mockReturnValue(new Map([['anthropic::claude-opus', 'Claude Opus']]))

    await provider.prepareDispatch(makeSubscriber(), {
      ...openReq({ userMessageParts: [{ type: 'text', text: 'edited' }] }),
      trigger: 'edit-agent-message',
      editTarget: { messageId: 'msg-1', version: 'v1' }
    } as MainDispatchRequest)

    expect(mocks.saveMessagesTx).toHaveBeenCalledWith({}, expect.anything(), {
      id: 'agent-1',
      updatedAt: '2026-01-01T00:00:00.000Z',
      model: 'anthropic::claude-sonnet',
      type: 'claude-code'
    })
  })

  it('strips stale data-handoff parts before persisting an edited or retried message', async () => {
    await provider.prepareDispatch(makeSubscriber(), {
      ...openReq({
        userMessageParts: [
          {
            type: 'data-handoff',
            data: { mode: 'full', fromAgent: { name: 'Agent A' }, toAgent: { id: 'agent-1', name: 'My Agent' } }
          },
          { type: 'text', text: 'retried after handoff' }
        ]
      }),
      trigger: 'edit-agent-message',
      editTarget: { messageId: 'msg-1', version: 'v1' }
    } as MainDispatchRequest)

    const savedMessages = mocks.saveMessagesTx.mock.calls[0][1].messages
    expect(savedMessages[0].data.parts).toEqual([{ type: 'text', text: 'retried after handoff' }])
  })

  it.each([undefined, 'context-1'])(
    'preserves durable edit reservation and model-default guard (context: %s)',
    async (nativeContextId) => {
      runtimeDriverRegistry.register({
        type: 'pi-durable',
        connect: vi.fn(),
        validateSession: mocks.runtimeValidateSession
      })
      mocks.getSession.mockReturnValue({
        id: 'session-1',
        agentId: 'agent-1',
        model: 'anthropic::claude-opus',
        workspace: { path: '/tmp' }
      })
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        name: 'My Agent',
        type: 'pi-durable',
        model: 'anthropic::claude-sonnet',
        updatedAt: '2026-01-01T00:00:00.000Z'
      })
      mocks.runtimeEditSession.mockImplementation(async (_sessionId, _target, fn) =>
        fn({}, 'native-session', nativeContextId, undefined, undefined, [])
      )
      mocks.reserveDurableBranchTx.mockReturnValueOnce({ id: 'reserved-durable-ctx' })
      await provider.prepareDispatch(makeSubscriber(), {
        ...openReq({ userMessageParts: [{ type: 'text', text: 'edited' }] }),
        trigger: 'edit-agent-message',
        editTarget: { messageId: 'msg-1', version: 'v1' }
      } as MainDispatchRequest)
      expect(mocks.saveMessagesTx).toHaveBeenCalledWith(
        {},
        expect.anything(),
        expect.objectContaining({ model: 'anthropic::claude-sonnet', type: 'pi-durable' })
      )
      expect(mocks.reserveDurableBranchTx).toHaveBeenCalledWith(
        {},
        'session-1',
        expect.any(String),
        'native-session',
        nativeContextId
      )
      expect(mocks.stampMessageContextTx).toHaveBeenCalledWith(
        {},
        'session-1',
        [expect.any(String)],
        'reserved-durable-ctx'
      )
    }
  )

  it('reserves a fresh local context and stamps the edited input for local runtimes', async () => {
    runtimeDriverRegistry.register({
      type: 'local',
      connect: vi.fn(),
      validateSession: mocks.runtimeValidateSession
    })
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'opencode::deepseek-v4.1-flash',
      workspace: { path: '/tmp' }
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      name: 'My Agent',
      type: 'local',
      model: 'opencode::deepseek-v4.1-flash',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    mocks.reserveLocalBranchTx.mockReturnValueOnce({ id: 'reserved-local-ctx' })
    await provider.prepareDispatch(makeSubscriber(), {
      ...openReq({ userMessageParts: [{ type: 'text', text: 'edited' }] }),
      trigger: 'edit-agent-message',
      editTarget: { messageId: 'msg-1', version: 'v1' }
    } as MainDispatchRequest)
    expect(mocks.reserveLocalBranchTx).toHaveBeenCalledWith({}, 'session-1', 'agent-1', expect.any(String))
    expect(mocks.stampMessageContextTx).toHaveBeenCalledWith(
      {},
      'session-1',
      [expect.any(String)],
      'reserved-local-ctx'
    )
  })

  it.each([
    ['anthropic::claude-opus', 'anthropic::claude-sonnet', 'anthropic::claude-opus'],
    ['anthropic::claude-opus', null, 'anthropic::claude-opus'],
    [null, 'anthropic::claude-sonnet', 'anthropic::claude-sonnet']
  ])('uses session model %s or Agent default %s for a delivery', async (sessionModel, agentModel, expected) => {
    mocks.getSession.mockReturnValue({ id: 'session-1', agentId: 'agent-1', model: sessionModel })
    mocks.getAgent.mockReturnValue({ id: 'agent-1', name: 'My Agent', type: 'claude-code', model: agentModel })
    const timestamp = '2026-01-01T00:00:00.000Z'

    const validated = await provider.validateDispatch(
      openReq({
        headless: true,
        agentDeliveryMessage: {
          id: 'delivery-1',
          sessionId: 'session-1',
          role: 'user',
          data: { parts: [{ type: 'text', text: 'Delivered task' }] },
          status: 'success',
          modelId: null,
          messageSnapshot: null,
          stats: null,
          searchableText: 'Delivered task',
          createdAt: timestamp,
          updatedAt: timestamp,
          delivery: {
            version: 1,
            sender: { agentId: 'agent-1', sessionId: 'source-session' },
            receiver: { agentId: 'agent-1', sessionId: 'session-1' },
            replyPolicy: 'none',
            sourceMessageId: null,
            outcome: null,
            error: null,
            statusAt: timestamp,
            status: 'accepted',
            inReplyTo: null,
            turnRef: null
          }
        }
      })
    )

    expect(validated).toMatchObject({ uniqueModelId: expected, headless: true, autoApproveHeadlessTools: true })
    expect(mocks.runtimeValidateSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'session-1' }), {
      useAgentDefaultModel: false
    })
  })

  it('keeps headless scheduled runs on the agent default model', async () => {
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'anthropic::claude-opus',
      workspace: { path: '/tmp' }
    })

    const prepared = await provider.prepareDispatch(makeSubscriber(), openReq({ headless: true }))

    expect(prepared.models[0].modelId).toBe('anthropic::claude-sonnet')
    expect(mocks.runtimeBeginTurn).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'anthropic::claude-sonnet' })
    )
    expect(mocks.runtimeValidateSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'session-1' }), {
      useAgentDefaultModel: true
    })
  })

  it('does not auto-name a busy follow-up turn', async () => {
    const subscriber = makeSubscriber()
    mocks.runtimeIsSessionBusy.mockReturnValue(true)

    await provider.prepareDispatch(subscriber, openReq({ userMessageParts: [{ type: 'text', text: 'busy hello' }] }))

    expect(mocks.maybeRenameAgentSessionFromFirstUserMessage).not.toHaveBeenCalled()
    expect(mocks.hasSessionMessages).toHaveBeenCalledWith('session-1')
  })

  it.each([false, true])('repairs technical OpenClaw titles only when not manually named: %s', async (manual) => {
    mocks.hasSessionMessages.mockReturnValue(true)
    mocks.getSession.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      name: 'agent:main:acp-bridge:uuid',
      isNameManuallyEdited: manual
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      localRuntime: { presetId: 'openclaw', providerId: 'provider-openclaw', enabled: true, args: [], env: {} }
    })
    const validated = await provider.validateDispatch(openReq())
    expect(validated.shouldAutoNameInitialTurn).toBe(!manual)
  })

  it('does not auto-name a later idle turn in a session with messages', async () => {
    mocks.hasSessionMessages.mockReturnValue(true)

    await provider.prepareDispatch(makeSubscriber(), openReq())

    expect(mocks.maybeRenameAgentSessionFromFirstUserMessage).not.toHaveBeenCalled()
    expect(mocks.runtimeBeginTurn).toHaveBeenCalledWith(expect.objectContaining({ shouldAutoName: false }))
  })

  it('persists a local turn with a Cherry knowledge scope and rejects runtimes without knowledge base support', async () => {
    const { AGENT_RUNTIME_CAPABILITIES } = await import('@shared/ai/agentRuntimeCapabilities')
    runtimeDriverRegistry.register({ type: 'local', connect: vi.fn(), validateSession: mocks.runtimeValidateSession })
    mocks.getAgent.mockReturnValue({ id: 'agent-1', type: 'local', model: null, configuration: {} })

    const knowledgeParts = [
      { type: 'text' as const, text: 'search the selected base' },
      { type: 'data-knowledge-scope' as const, data: { baseIds: ['base-1'] } }
    ]

    await provider.prepareDispatch(makeSubscriber(), openReq({ userMessageParts: knowledgeParts }))
    expect(mocks.saveMessagesTx).toHaveBeenCalledTimes(1)
    expect(mocks.saveMessagesTx.mock.calls[0]?.[1]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          data: {
            parts: expect.arrayContaining([
              expect.objectContaining({ type: 'data-knowledge-scope', data: { baseIds: ['base-1'] } })
            ])
          }
        })
      ])
    )

    mocks.saveMessagesTx.mockClear()
    const localCaps = AGENT_RUNTIME_CAPABILITIES.local as { knowledgeBases: boolean }
    const original = localCaps.knowledgeBases
    localCaps.knowledgeBases = false
    try {
      await expect(
        provider.prepareDispatch(makeSubscriber(), openReq({ userMessageParts: knowledgeParts }))
      ).rejects.toThrow('knowledge bases are not supported by the agent runtime')
      expect(mocks.saveMessagesTx).not.toHaveBeenCalled()
    } finally {
      localCaps.knowledgeBases = original
    }
  })

  it('rejects agent sessions without a registered runtime driver', async () => {
    runtimeDriverRegistry.clearForTest()
    mocks.getAgent.mockReturnValue({ id: 'agent-1', type: 'custom-runtime', model: 'anthropic::claude-sonnet' })

    await expect(provider.prepareDispatch(makeSubscriber(), openReq())).rejects.toThrow(
      'Unsupported agent runtime type: custom-runtime'
    )
    expect(mocks.saveMessage).not.toHaveBeenCalled()
    expect(mocks.saveMessagesTx).not.toHaveBeenCalled()
  })

  describe('edit-agent-message hidden channel metadata', () => {
    const storedContext = createChannelContextPart({ channel: 'feishu', chatId: 'oc_123', chatType: 'group' })
    const forgedContext = createChannelContextPart({ channel: 'feishu', chatId: 'oc_forged', chatType: 'group' })

    function editReq(userMessageParts: CherryMessagePart[]): MainDispatchRequest {
      // Mirror production ingress: ai.agent.session.edit_resend strips renderer parts before the
      // request reaches this provider, which then trusts its main-process callers.
      return openReq({
        trigger: 'edit-agent-message',
        editTarget: { messageId: 'msg-1', version: 'v1' },
        userMessageParts: stripChannelContextParts(userMessageParts)
      })
    }

    function persistedUserParts(): unknown {
      expect(mocks.saveMessagesTx).toHaveBeenCalledOnce()
      return mocks.saveMessagesTx.mock.calls[0][1].messages[0].data.parts
    }

    it('restores the stored source-chat identity onto the resent turn', async () => {
      storedEditParts = [{ type: 'text', text: 'original' } as never, storedContext]

      await provider.prepareDispatch(makeSubscriber(), editReq([{ type: 'text', text: 'edited' }]))

      expect(persistedUserParts()).toEqual([{ type: 'text', text: 'edited' }, storedContext])
      // beginTurn serves the restored identity to the runtime.
      expect(mocks.runtimeBeginTurn.mock.calls[0][0].userMessage.data.parts).toEqual([
        { type: 'text', text: 'edited' },
        storedContext
      ])
    })

    it('replaces a schema-valid renderer forgery with the stored identity', async () => {
      storedEditParts = [{ type: 'text', text: 'original' } as never, storedContext]

      await provider.prepareDispatch(makeSubscriber(), editReq([forgedContext, { type: 'text', text: 'edited' }]))

      const parts = persistedUserParts() as { type: string; data?: { chatId: string } }[]
      expect(parts.filter((part) => part.type === 'data-channel-context')).toEqual([storedContext])
      expect(JSON.stringify(parts)).not.toContain('oc_forged')
    })

    it('drops a forgery outright when the stored message carried no context', async () => {
      storedEditParts = [{ type: 'text', text: 'original' } as never]

      await provider.prepareDispatch(makeSubscriber(), editReq([forgedContext, { type: 'text', text: 'edited' }]))

      expect(persistedUserParts()).toEqual([{ type: 'text', text: 'edited' }])
    })

    it('keeps command text byte-identical while restoring hidden metadata', async () => {
      storedEditParts = [{ type: 'text', text: '/compact' } as never, storedContext]

      await provider.prepareDispatch(makeSubscriber(), editReq([{ type: 'text', text: '/compact' }]))

      expect(persistedUserParts()).toEqual([{ type: 'text', text: '/compact' }, storedContext])
    })

    it('preserves trusted main-process channel context through submit dispatch', async () => {
      // Facade contract (ChannelMessageHandler -> startAgentSessionRun): main-authored parts carry
      // the hidden source-chat identity with no durable delivery message, and this layer must not
      // strip them. Renderer forgery is stripped upstream at the IPC ingress (covered in ai.test).
      await provider.prepareDispatch(
        makeSubscriber(),
        openReq({ userMessageParts: [storedContext, { type: 'text', text: 'hello from feishu' }] })
      )

      expect(mocks.saveMessagesTx).toHaveBeenCalledOnce()
      const parts = mocks.saveMessagesTx.mock.calls[0][1].messages[0].data.parts
      expect(parts).toEqual([storedContext, { type: 'text', text: 'hello from feishu' }])
      expect(mocks.runtimeBeginTurn.mock.calls[0][0].userMessage.data.parts).toEqual([
        storedContext,
        { type: 'text', text: 'hello from feishu' }
      ])
    })
  })
})
