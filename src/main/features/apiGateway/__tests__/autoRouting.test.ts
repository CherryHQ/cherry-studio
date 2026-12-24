import { MockApplicationUtils } from '@test-mocks/main/application'
import { APICallError } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { StreamListener } from '@main/ai/streamManager/types'
import { serializeError } from '@main/ai/utils/serializeError'
import { createUniqueModelId, ENDPOINT_TYPE } from '@shared/data/types/model'

const mocks = vi.hoisted(() => ({
  streamPrompt: vi.fn(),
  abort: vi.fn(),
  getProvider: vi.fn(),
  listModels: vi.fn(),
  route: vi.fn(),
  commit: vi.fn(),
  listeners: [] as StreamListener[],
  replay: new Map<string, Record<string, unknown>>()
}))

vi.mock('@main/utils/appEdition', () => ({ getAppEdition: () => 'global' }))
vi.mock('@data/services/ProviderService', () => ({ providerService: { getByProviderId: mocks.getProvider } }))
vi.mock('@data/services/ModelService', () => ({ modelService: { list: mocks.listModels } }))
vi.mock('@data/services/AgentSessionContextService', () => ({
  agentSessionContextService: {
    readClaudeCodeReplay: (sessionId: string) => mocks.replay.get(sessionId),
    saveClaudeCodeReplay: (sessionId: string, entries: [string, unknown][]) =>
      mocks.replay.set(sessionId, { ...mocks.replay.get(sessionId), ...Object.fromEntries(entries) })
  }
}))
const { modelRouterRegistry } = await import('@main/ai/routing')
const { CHERRY_CLOUD_AUTO_MODEL_ID } = await import('@shared/data/presets/cherryai')
const { saveClaudeCodeReplay } = await import('../claudeCodeReplay')
const { createGatewayObjectTransports } = await import('../objectStream')
const { processMessage } = await import('../proxyStream')

const CLOUD = 'cherryai-subscription'
const cloudModel = (modelId: string) => ({
  id: createUniqueModelId(CLOUD, modelId),
  providerId: CLOUD,
  apiModelId: modelId,
  capabilities: [],
  endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
})

function upstreamFailure(code: string, statusCode = 502) {
  return new APICallError({
    message: code,
    url: 'https://cloud.invalid/v1/messages',
    requestBodyValues: {},
    statusCode,
    responseBody: JSON.stringify({ error: { code } })
  })
}

const failBeforeContent = (listener: StreamListener, error: unknown) =>
  void listener.onError({ status: 'error', error: serializeError(error) } as never, error)

const answer = async (listener: StreamListener, text: string) => {
  listener.onChunk({ type: 'text-start', id: 't' })
  listener.onChunk({ type: 'text-delta', id: 't', delta: text })
  listener.onChunk({ type: 'text-end', id: 't' })
  listener.onChunk({ type: 'finish', finishReason: 'stop' })
  await listener.onDone({ status: 'success' } as never)
}

const streamedModels = () =>
  mocks.streamPrompt.mock.calls.map(([options]) => (options as { uniqueModelId: string }).uniqueModelId)

const nextListener = (count: number) => vi.waitFor(() => expect(mocks.listeners).toHaveLength(count))

const agentContext = {
  agentSessionId: 'session-1',
  reasoningEffort: 'default' as const,
  fastMode: false,
  resolveUsage: () => undefined
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listeners.length = 0
  mocks.replay.clear()
  mocks.getProvider.mockReturnValue({ id: CLOUD, name: 'Cherry Cloud', isEnabled: true })
  mocks.listModels.mockReturnValue([cloudModel('flash'), cloudModel('reserve')])
  mocks.route.mockResolvedValue({
    uniqueModelId: createUniqueModelId(CLOUD, 'flash'),
    fallbackModelIds: [createUniqueModelId(CLOUD, 'reserve')],
    shouldSwitchModel: (error: unknown) =>
      (APICallError.isInstance(error) && error.statusCode === 502) || (error as Error).name === 'TimeoutError',
    commit: mocks.commit,
    wrapAttempt: (model: unknown) => model
  })
  modelRouterRegistry.clearForTest()
  modelRouterRegistry.register({
    modelId: CHERRY_CLOUD_AUTO_MODEL_ID,
    matchesAddress: (address: string) => address === `${CLOUD}:auto`,
    agentConversationId: (sessionId: string) => `agent-session:${sessionId}`,
    route: mocks.route
  })
  mocks.streamPrompt.mockImplementation((options: { listener: StreamListener }) => {
    mocks.listeners.push(options.listener)
  })
  MockApplicationUtils.setService('AiStreamManager', { streamPrompt: mocks.streamPrompt, abort: mocks.abort })
})

afterEach(() => {
  modelRouterRegistry.clearForTest()
  MockApplicationUtils.resetServices()
})

describe('Cherry Cloud Auto on the Claude Code HTTP gateway', () => {
  const autoRequest = (overrides: { onError?: () => void } = {}) => ({
    params: { model: `${CLOUD}:auto`, max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }], stream: true },
    inputFormat: 'anthropic' as const,
    outputFormat: 'anthropic' as const,
    requestHeaders: new Headers(),
    ...overrides
  })

  beforeEach(() => {
    MockApplicationUtils.setService('ApiGatewayService', {
      isInternalRequest: () => true,
      getCredentialScope: () => undefined,
      getAgentSessionId: () => 'session-1',
      resolveAgentSessionUsage: () => undefined
    })
  })

  it('prepares the step again on the next model when the first fails before content', async () => {
    const release = vi.fn()
    const onError = vi.fn()
    const pending = processMessage(autoRequest({ onError }), release)

    await nextListener(1)
    failBeforeContent(mocks.listeners[0], upstreamFailure('UPSTREAM_UNAVAILABLE'))
    await nextListener(2)
    // The next attempt still holds the request slot.
    expect(release).not.toHaveBeenCalled()
    await answer(mocks.listeners[1], 'From reserve')
    const response = await pending

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('From reserve')
    expect(streamedModels()).toEqual([createUniqueModelId(CLOUD, 'flash'), createUniqueModelId(CLOUD, 'reserve')])
    // The abandoned attempt neither reports an error nor frees the request slot twice.
    expect(onError).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
    expect(mocks.commit).toHaveBeenCalledWith(createUniqueModelId(CLOUD, 'reserve'))
  })

  it('surfaces a failure the policy does not move on from, without trying another model', async () => {
    const release = vi.fn()
    const onError = vi.fn()
    const pending = processMessage(autoRequest({ onError }), release)

    await nextListener(1)
    failBeforeContent(mocks.listeners[0], upstreamFailure('AUTH_REQUIRED', 401))

    await expect(pending).rejects.toBeDefined()
    expect(streamedModels()).toEqual([createUniqueModelId(CLOUD, 'flash')])
    expect(onError).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('moves on when only a start marker arrived before the failure', async () => {
    const pending = processMessage(autoRequest())

    await nextListener(1)
    mocks.listeners[0].onChunk({ type: 'text-start', id: 't' })
    mocks.listeners[0].onChunk({ type: 'text-delta', id: 't', delta: '' })
    failBeforeContent(mocks.listeners[0], upstreamFailure('UPSTREAM_UNAVAILABLE'))
    await nextListener(2)
    await answer(mocks.listeners[1], 'From reserve')

    expect(await (await pending).text()).toContain('From reserve')
  })

  it('moves on when the first model goes idle before any content', async () => {
    const pending = processMessage(autoRequest())

    await nextListener(1)
    void mocks.listeners[0].onPaused({ status: 'paused' } as never)
    await nextListener(2)
    await answer(mocks.listeners[1], 'From reserve')

    expect(await (await pending).text()).toContain('From reserve')
  })

  it('remembers no model when the client disconnects before any content', async () => {
    const controller = new AbortController()
    const pending = processMessage({ ...autoRequest(), signal: controller.signal })

    await nextListener(1)
    controller.abort()
    await pending

    expect(mocks.commit).not.toHaveBeenCalled()
  })

  it('sends a pending tool continuation to its origin model without planning Auto', async () => {
    const toolUse = { type: 'tool_use' as const, id: 'call-1', name: 'Read', input: { path: 'a.ts' } }
    saveClaudeCodeReplay('session-1', `${CLOUD}:flash`, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, [
      { block: toolUse, metadata: { cherry: { replayRouteId: 'route-flash', replayBinding: 'opaque-state' } } }
    ])
    // Auto is off by now; the continuation must still reach the model that started it.
    mocks.route.mockRejectedValue(new Error('Cherry Cloud Auto is unavailable'))
    const request = autoRequest()
    request.params.messages = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [toolUse] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'ok' }] }
    ] as never
    const pending = processMessage(request)

    await nextListener(1)
    failBeforeContent(mocks.listeners[0], upstreamFailure('UPSTREAM_UNAVAILABLE'))

    await expect(pending).rejects.toBeDefined()
    expect(mocks.route).not.toHaveBeenCalled()
    // The failed origin is not called again as if it were the next Auto model.
    expect(streamedModels()).toEqual([createUniqueModelId(CLOUD, 'flash')])
  })

  it('leaves Auto unrouted for a client that is not an Agent session', async () => {
    MockApplicationUtils.setService('ApiGatewayService', {
      isInternalRequest: () => false,
      getAgentSessionId: () => undefined,
      resolveAgentSessionUsage: () => undefined
    })

    await expect(processMessage(autoRequest())).rejects.toMatchObject({ status: 400 })
    expect(mocks.route).not.toHaveBeenCalled()
  })
})

describe('Cherry Cloud Auto attempts on the in-process object gateway', () => {
  const objectRequest = (model: string) =>
    createGatewayObjectTransports({
      agentContext: {
        ...agentContext,
        routingAttempt: { canSwitch: attempt.canSwitch, started: attempt.started }
      }
    })['anthropic-messages']({ model, max_tokens: 1024, messages: [], stream: true }, {})
  const attempt = { canSwitch: vi.fn(), started: vi.fn() }

  it('reports a switchable failure before content to the Agent instead of an upstream error', async () => {
    attempt.canSwitch.mockReturnValue(true)
    const failure = upstreamFailure('UPSTREAM_UNAVAILABLE')
    const pending = objectRequest(`${CLOUD}:flash`)

    await nextListener(1)
    failBeforeContent(mocks.listeners[0], failure)

    await expect(pending).rejects.toMatchObject({ name: 'AttemptSwitchError', failure })
    expect(attempt.canSwitch).toHaveBeenCalledWith(failure, `${CLOUD}:flash`)
  })

  it('still moves on when a start marker preceded the failure', async () => {
    attempt.canSwitch.mockReturnValue(true)
    const pending = objectRequest(`${CLOUD}:flash`)

    await nextListener(1)
    mocks.listeners[0].onChunk({ type: 'text-start', id: 't' })
    failBeforeContent(mocks.listeners[0], upstreamFailure('UPSTREAM_UNAVAILABLE'))

    await expect(pending).rejects.toMatchObject({ name: 'AttemptSwitchError' })
  })

  it('reports the model that started answering', async () => {
    const pending = objectRequest(`${CLOUD}:flash`)

    await nextListener(1)
    mocks.listeners[0].onChunk({ type: 'text-start', id: 't' })
    mocks.listeners[0].onChunk({ type: 'text-delta', id: 't', delta: 'Hi' })
    await pending

    expect(attempt.started).toHaveBeenCalledWith(`${CLOUD}:flash`)
  })
})
