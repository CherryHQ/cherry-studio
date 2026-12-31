import { MockApplicationUtils } from '@test-mocks/main/application'
import { APICallError, type UIMessageChunk } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { StreamIdleTimeoutError } from '@main/utils/withIdleTimeout'
import { createUniqueModelId, ENDPOINT_TYPE } from '@shared/data/types/model'

interface MockStreamHandle {
  controller: ReadableStreamDefaultController<UIMessageChunk>
  signal?: AbortSignal
}

const mocks = vi.hoisted(() => ({
  streamText: vi.fn(),
  getProvider: vi.fn(),
  listModels: vi.fn(),
  route: vi.fn(),
  commit: vi.fn(),
  streams: [] as MockStreamHandle[],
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

const failBeforeContent = (handle: MockStreamHandle, error: unknown) => handle.controller.error(error)

const answer = (handle: MockStreamHandle, text: string) => {
  handle.controller.enqueue({ type: 'text-start', id: 't' })
  handle.controller.enqueue({ type: 'text-delta', id: 't', delta: text })
  handle.controller.enqueue({ type: 'text-end', id: 't' })
  handle.controller.enqueue({ type: 'finish', finishReason: 'stop' })
  handle.controller.close()
}

const streamedModels = () =>
  mocks.streamText.mock.calls.map(([options]) => (options as { uniqueModelId: string }).uniqueModelId)

const nextStream = (count: number) => vi.waitFor(() => expect(mocks.streams).toHaveLength(count))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.streams.length = 0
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
  mocks.streamText.mockImplementation(async (options: { requestOptions?: { signal?: AbortSignal } }) => {
    let controller!: ReadableStreamDefaultController<UIMessageChunk>
    const stream = new ReadableStream<UIMessageChunk>({
      start(c) {
        controller = c
      }
    })
    mocks.streams.push({ controller, signal: options.requestOptions?.signal })
    return { kind: 'chunks' as const, stream }
  })
  MockApplicationUtils.setService('AiService', { streamText: mocks.streamText })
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

    await nextStream(1)
    failBeforeContent(mocks.streams[0], upstreamFailure('UPSTREAM_UNAVAILABLE'))
    await nextStream(2)
    // The next attempt still holds the request slot.
    expect(release).not.toHaveBeenCalled()
    answer(mocks.streams[1], 'From reserve')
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

    await nextStream(1)
    failBeforeContent(mocks.streams[0], upstreamFailure('AUTH_REQUIRED', 401))

    await expect(pending).rejects.toBeDefined()
    expect(streamedModels()).toEqual([createUniqueModelId(CLOUD, 'flash')])
    expect(onError).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('moves on when only a start marker arrived before the failure', async () => {
    const pending = processMessage(autoRequest())

    await nextStream(1)
    mocks.streams[0].controller.enqueue({ type: 'text-start', id: 't' })
    mocks.streams[0].controller.enqueue({ type: 'text-delta', id: 't', delta: '' })
    failBeforeContent(mocks.streams[0], upstreamFailure('UPSTREAM_UNAVAILABLE'))
    await nextStream(2)
    answer(mocks.streams[1], 'From reserve')

    expect(await (await pending).text()).toContain('From reserve')
  })

  it('moves on when the first model goes idle before any content', async () => {
    const pending = processMessage(autoRequest())

    await nextStream(1)
    failBeforeContent(mocks.streams[0], new StreamIdleTimeoutError())
    await nextStream(2)
    answer(mocks.streams[1], 'From reserve')

    expect(await (await pending).text()).toContain('From reserve')
  })

  it('remembers no model when the client disconnects before any content', async () => {
    const controller = new AbortController()
    const pending = processMessage({ ...autoRequest(), signal: controller.signal })

    await nextStream(1)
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

    await nextStream(1)
    failBeforeContent(mocks.streams[0], upstreamFailure('UPSTREAM_UNAVAILABLE'))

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
