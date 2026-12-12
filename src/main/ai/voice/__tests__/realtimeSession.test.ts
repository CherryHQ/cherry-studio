import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { customFetch } from '@main/ai/utils/customFetch'
import { agentService } from '@main/data/services/AgentService'
import { agentSessionMessageService } from '@main/data/services/AgentSessionMessageService'
import { agentSessionService } from '@main/data/services/AgentSessionService'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import type { VoiceRealtimeEvent } from '@shared/ai/voice'
import { createUniqueModelId, ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { createRealtimeSession } from '../realtimeSession'

const boundary = vi.hoisted(() => {
  class FakeSocket extends EventTarget {
    readyState = 1
    bufferedAmount = 0
    binaryType = 'nodebuffer'
    sent: Record<string, unknown>[] = []
    binarySent: Uint8Array[] = []
    constructor(
      readonly url: string,
      readonly options: { headers: Record<string, string> }
    ) {
      super()
    }
    on() {}
    close() {
      this.readyState = 3
      this.dispatchEvent(new Event('close'))
    }
    send(data: string | Uint8Array) {
      if (typeof data === 'string') this.sent.push(JSON.parse(data))
      else this.binarySent.push(data)
    }
    receive(event: Record<string, unknown> | Uint8Array) {
      this.dispatchEvent(
        new MessageEvent('message', { data: event instanceof Uint8Array ? event : JSON.stringify(event) })
      )
    }
  }

  const turnListeners = new Set<(event: Record<string, unknown>) => void>()
  return {
    dispatchCommand: vi.fn(),
    abortAndDrain: vi.fn(),
    inspectSession: vi.fn(),
    recordExternalContext: vi.fn(),
    turnListeners,
    sockets: [] as FakeSocket[],
    FakeSocket
  }
})

vi.mock('ws', () => ({
  default: class extends boundary.FakeSocket {
    constructor(url: string, _protocols: unknown, options: { headers: Record<string, string> }) {
      super(url, options)
      boundary.sockets.push(this)
    }
  }
}))
vi.mock('@main/ai/utils/customFetch', () => ({ customFetch: vi.fn() }))
vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const mocks = mockApplicationFactory()
  mocks.application.get.mockImplementation((name) => {
    if (name === 'AiStreamManager') {
      return { dispatchCommand: boundary.dispatchCommand, abortAndDrain: boundary.abortAndDrain }
    }
    if (name === 'AgentSessionRuntimeService') {
      return {
        inspect: boundary.inspectSession,
        recordExternalContext: boundary.recordExternalContext,
        onTurnTerminal: (listener: (event: Record<string, unknown>) => void) => {
          boundary.turnListeners.add(listener)
          return { dispose: () => boundary.turnListeners.delete(listener) }
        }
      }
    }
    return defaultServiceInstances[name as keyof typeof defaultServiceInstances]
  })
  return mocks
})
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

const secret = 'long-lived-key'
const openai = {
  sessionId: crypto.randomUUID(),
  modelId: createUniqueModelId('openai', 'gpt-realtime'),
  voice: 'marin'
}

function pcm(...samples: number[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true))
  return bytes
}

async function readySocket() {
  await vi.waitFor(() => expect(boundary.sockets.at(-1)?.sent.length).toBeGreaterThan(0))
  const socket = boundary.sockets.at(-1)!
  socket.receive({ type: 'session.updated' })
  return socket
}

describe('Realtime Main transport', () => {
  setupTestDatabase()

  beforeEach(() => {
    boundary.sockets.length = 0
    boundary.turnListeners.clear()
    boundary.dispatchCommand.mockReset()
    boundary.abortAndDrain.mockReset()
    boundary.inspectSession.mockReset()
    boundary.recordExternalContext.mockReset()
    vi.mocked(customFetch).mockReset()
    vi.spyOn(providerService, 'getRotatedApiKey').mockReturnValue(secret)
    vi.spyOn(providerService, 'getByProviderId').mockReturnValue(
      makeProvider({
        id: 'openai',
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.openai.com/v1' } }
      })
    )
    vi.spyOn(modelService, 'getByKey').mockReturnValue(
      makeModel({
        id: openai.modelId,
        apiModelId: 'gpt-realtime',
        capabilities: [MODEL_CAPABILITY.REALTIME]
      })
    )
    vi.mocked(application.get('PreferenceService').get).mockImplementation(() => 'en-US')
  })

  it('mints a scoped client secret with provider model, voice and instructions without client tools', async () => {
    vi.mocked(customFetch).mockResolvedValue(new Response(JSON.stringify({ value: 'ek_test_session' })))
    const session = createRealtimeSession({ ...openai, instructions: 'An assistant prompt' }, vi.fn())
    const result = await session.connect()
    expect(result).toMatchObject({ transport: 'webrtc', clientSecret: 'ek_test_session' })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(boundary.sockets).toHaveLength(0)
    const [[url, init]] = vi.mocked(customFetch).mock.calls
    expect(url).toBe('https://api.openai.com/v1/realtime/client_secrets')
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${secret}`)
    const parsedBody = JSON.parse(init!.body as string)
    expect(parsedBody).toMatchObject({
      session: {
        type: 'realtime',
        model: 'gpt-realtime',
        instructions: 'An assistant prompt',
        audio: { output: { voice: 'marin' } }
      }
    })
    expect(parsedBody.session.tools).toBeUndefined()
    await session.close()
  })

  it('falls back to a Main socket, resamples across packet boundaries and drops cancelled output', async () => {
    vi.mocked(customFetch).mockResolvedValue(new Response(null, { status: 503 }))
    const events: VoiceRealtimeEvent[] = []
    const session = createRealtimeSession(openai, (event) => events.push(event))
    const connecting = session.connect()
    const socket = await readySocket()
    await expect(connecting).resolves.toEqual({ sessionId: openai.sessionId, transport: 'ws' })
    expect(new Headers(socket.options.headers).get('authorization')).toBe(`Bearer ${secret}`)
    session.sendAudio(pcm(0, 300))
    session.sendAudio(pcm(600, 900))
    const packets = socket.sent.filter(({ type }) => type === 'input_audio_buffer.append')
    expect(Buffer.concat(packets.map(({ audio }) => Buffer.from(audio as string, 'base64')))).toEqual(
      Buffer.from(pcm(0, 200, 400, 600, 800))
    )
    const delta = Buffer.from(pcm(-32768, 16384)).toString('base64')
    socket.receive({ type: 'response.created' })
    socket.receive({ type: 'response.output_audio.delta', item_id: 'first', delta })
    session.interrupt(18)
    socket.receive({ type: 'response.output_audio.delta', item_id: 'first', delta })
    socket.receive({ type: 'response.done' })
    socket.receive({ type: 'response.created' })
    socket.receive({ type: 'response.output_audio.delta', item_id: 'next', delta })
    expect(events.filter(({ type }) => type === 'audio')).toEqual(
      [0, 1].map((generation) => ({
        type: 'audio',
        generation,
        sampleRate: 24000,
        samples: new Float32Array([-1, 0.5])
      }))
    )
    expect(socket.sent).toContainEqual({
      type: 'conversation.item.truncate',
      item_id: 'first',
      content_index: 0,
      audio_end_ms: 18
    })
    socket.close()
    expect(events.at(-1)).toMatchObject({ type: 'error', recoverable: true })
    await session.close()
  })

  it('refreshes the whole provider target and restores prior turns on a new socket', async () => {
    const session = createRealtimeSession(openai, vi.fn())
    const [, first] = await Promise.all([session.connect(false), readySocket()])
    first.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u',
      transcript: 'Remember Thursday'
    })
    first.close()
    const next = makeProvider({
      id: 'openai',
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://new.example/v1' } }
    })
    next.settings.extraHeaders = { 'X-Account': 'new' }
    vi.mocked(providerService.getByProviderId).mockReturnValue(next)
    vi.mocked(providerService.getRotatedApiKey).mockReturnValue('rotated')
    const connecting = session.connect(false)
    await vi.waitFor(() => expect(boundary.sockets).toHaveLength(2))
    const second = await readySocket()
    await connecting
    expect(second.url).toBe('wss://new.example/v1/realtime?model=gpt-realtime')
    const headers = new Headers(second.options.headers)
    expect(headers.get('authorization')).toBe('Bearer rotated')
    expect(headers.get('x-account')).toBe('new')
    expect(second.sent[0]).toMatchObject({ session: { instructions: expect.stringContaining('Remember Thursday') } })
    vi.mocked(modelService.getByKey).mockReturnValue(makeModel({ id: openai.modelId, capabilities: [] }))
    await expect(session.connect(false)).rejects.toMatchObject({ reason: 'unsupported' })
    expect(boundary.sockets).toHaveLength(2)
    await session.close()
  })

  it('waits for Gemini setup and proxies original 16 kHz PCM and transcripts', async () => {
    vi.spyOn(providerService, 'getByProviderId').mockReturnValue(
      makeProvider({
        id: 'gemini',
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }
        }
      })
    )
    vi.spyOn(modelService, 'getByKey').mockReturnValue(
      makeModel({
        id: createUniqueModelId('gemini', 'live-audio'),
        apiModelId: 'live-audio',
        capabilities: [MODEL_CAPABILITY.REALTIME]
      })
    )
    const emit = vi.fn()
    const session = createRealtimeSession(
      { ...openai, topicId: 'agent-session:gem', modelId: createUniqueModelId('gemini', 'live-audio') },
      emit
    )
    const connecting = session.connect()
    await vi.waitFor(() => expect(boundary.sockets[0]?.sent).toHaveLength(1))
    const socket = boundary.sockets[0]
    expect(socket.url).toContain('BidiGenerateContent')
    expect(new Headers(socket.options.headers).get('x-goog-api-key')).toBe(secret)
    socket.receive({ setupComplete: {} })
    await expect(connecting).resolves.toMatchObject({ transport: 'ws' })
    socket.bufferedAmount = 16 * 1024
    session.sendAudio(Uint8Array.of(1, 1))
    expect(socket.sent).toHaveLength(1)
    socket.bufferedAmount = 0
    session.sendAudio(Uint8Array.of(0, 0))
    expect(socket.sent.slice(1)).toEqual([
      { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AAA=' } } }
    ])
    socket.receive({ serverContent: { inputTranscription: { text: 'Hello ' } } })
    socket.receive({ serverContent: { inputTranscription: { text: 'there', finished: true } } })
    expect(emit).toHaveBeenCalledWith({ type: 'user_transcript', text: 'Hello there', final: true })
    socket.receive({ serverContent: { interrupted: true } })
    expect(emit.mock.calls.filter(([e]) => e.type === 'barge_in')).toEqual([[{ type: 'barge_in', generation: 1 }]])
    socket.receive({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle-1' } })
    socket.receive({ goAway: { timeLeft: '10s' } })
    expect(emit).toHaveBeenCalledWith({ type: 'error', reason: 'operation_failed', recoverable: true })
    const resumed = session.connect(false)
    await vi.waitFor(() => expect(boundary.sockets[1]?.sent).toHaveLength(1))
    const next = boundary.sockets[1]
    next.receive({ setupComplete: {} })
    await resumed
    expect(next.sent[0]).toMatchObject({
      setup: {
        sessionResumption: { handle: 'handle-1' },
        tools: [
          {
            functionDeclarations: expect.arrayContaining([
              expect.objectContaining({
                name: 'submit_work',
                parametersJsonSchema: expect.objectContaining({
                  additionalProperties: false,
                  required: ['instruction']
                })
              })
            ])
          }
        ]
      }
    })
    expect(JSON.stringify(next.sent[0])).not.toContain('Hello there')
    next.receive({ sessionResumptionUpdate: { resumable: false } })
    next.receive({ goAway: { timeLeft: '5s' } })
    const fallback = session.connect(false)
    await vi.waitFor(() => expect(boundary.sockets[2]?.sent).toHaveLength(1))
    const fresh = boundary.sockets[2]
    fresh.receive({ setupComplete: {} })
    await fallback
    expect(fresh.sent[0]).toMatchObject({
      setup: { systemInstruction: { parts: [{ text: expect.stringContaining('Hello there') }] } }
    })
    expect(JSON.stringify(fresh.sent[0])).not.toContain('handle-1')
    await session.close()
  })

  it('waits for the Volcengine binary handshake and keeps its access key in Main', async () => {
    const modelId = createUniqueModelId('volcengine-speech', 'doubao-realtime')
    const provider = makeProvider({
      id: 'volcengine-speech',
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openspeech.bytedance.com' } }
    })
    provider.settings.extraHeaders = { 'X-Api-App-Id': 'app-id' }
    vi.spyOn(providerService, 'getByProviderId').mockReturnValue(provider)
    vi.spyOn(modelService, 'getByKey').mockReturnValue(
      makeModel({ id: modelId, capabilities: [MODEL_CAPABILITY.REALTIME] })
    )
    const emit = vi.fn()
    const session = createRealtimeSession({ ...openai, modelId }, emit)
    const connecting = session.connect()
    await vi.waitFor(() => expect(boundary.sockets[0]?.binarySent).toHaveLength(1))
    const socket = boundary.sockets[0]
    expect(socket.url).toBe('wss://openspeech.bytedance.com/api/v3/realtime/dialogue')
    expect(new Headers(socket.options.headers).get('x-api-access-key')).toBe(secret)
    socket.receive(Buffer.from('1194100000000032000000027b7d', 'hex'))
    expect(socket.binarySent).toHaveLength(2)
    socket.receive(Buffer.from('1194100000000096000000027b7d', 'hex'))
    await expect(connecting).resolves.toEqual({ sessionId: openai.sessionId, transport: 'ws' })
    socket.bufferedAmount = 16 * 1024
    session.sendAudio(Uint8Array.of(0, 0))
    expect(socket.binarySent).toHaveLength(2)
    socket.bufferedAmount = 0
    session.sendAudio(Uint8Array.of(1, 2, 3, 4))
    socket.receive(Buffer.from('11941000000001c2000000027b7d', 'hex'))
    expect(emit.mock.calls.filter(([e]) => e.type === 'barge_in')).toEqual([[{ type: 'barge_in', generation: 1 }]])
    expect(socket.binarySent[2].subarray(-4)).toEqual(Uint8Array.of(1, 2, 3, 4))
    await session.close()
  })

  it('truncates OpenAI WS output after server-initiated barge-in and rejects unsupported realtime relays', async () => {
    vi.spyOn(providerService, 'getByProviderId').mockReturnValueOnce(
      makeProvider({
        id: 'custom-relay',
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example/v1' } }
      })
    )
    vi.spyOn(modelService, 'getByKey').mockReturnValueOnce(
      makeModel({
        id: createUniqueModelId('custom-relay', 'gpt-realtime'),
        capabilities: [MODEL_CAPABILITY.REALTIME]
      })
    )
    expect(() =>
      createRealtimeSession({ ...openai, modelId: createUniqueModelId('custom-relay', 'gpt-realtime') }, vi.fn())
    ).toThrow(/unsupported/)

    const emit = vi.fn()
    const session = createRealtimeSession(openai, emit)
    const connecting = session.connect(false)
    const socket = await readySocket()
    await connecting
    socket.receive({ type: 'response.created' })
    socket.receive({
      type: 'response.output_audio.delta',
      item_id: 'auto-item',
      delta: Buffer.from(pcm(10, 20)).toString('base64')
    })
    socket.receive({ type: 'input_audio_buffer.speech_started' })
    expect(emit).toHaveBeenCalledWith({ type: 'barge_in', generation: 1, truncateItemId: 'auto-item' })
    session.interrupt(42, 'auto-item')
    expect(socket.sent).toContainEqual({
      type: 'conversation.item.truncate',
      item_id: 'auto-item',
      content_index: 0,
      audio_end_ms: 42
    })
    await session.close()
  })

  it('bridges agent-session calls to AiStreamManager and AgentSessionRuntimeService cleanly', async () => {
    const sessionId = 'agent-sess-1'
    const topicId = `agent-session:${sessionId}`
    vi.spyOn(agentSessionService, 'getById').mockReturnValue({
      id: sessionId,
      agentId: 'agent-1'
    } as ReturnType<typeof agentSessionService.getById>)
    vi.spyOn(agentService, 'getAgent').mockReturnValue({
      id: 'agent-1',
      name: 'Coder',
      instructions: 'Inspect repo first.'
    } as ReturnType<typeof agentService.getAgent>)
    vi.spyOn(agentSessionMessageService, 'getSessionMessage').mockReturnValue({
      id: 'msg-1',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'Updated src/app.ts and tests passed.' }] }
    } as ReturnType<typeof agentSessionMessageService.getSessionMessage>)
    vi.spyOn(agentSessionMessageService, 'listSessionMessages').mockReturnValue({
      items: [
        {
          id: 'msg-1',
          role: 'assistant',
          data: { parts: [{ type: 'text', text: 'Updated src/app.ts and tests passed.' }] }
        }
      ]
    } as unknown as ReturnType<typeof agentSessionMessageService.listSessionMessages>)

    vi.mocked(customFetch).mockResolvedValueOnce(new Response(JSON.stringify({ value: 'ek_agent_rtc' })))
    const rtcEvents: VoiceRealtimeEvent[] = []
    const rtcSession = createRealtimeSession({ ...openai, topicId }, (event) => rtcEvents.push(event), 'win-1')
    const rtcStart = await rtcSession.connect()
    expect(rtcStart).toMatchObject({ transport: 'webrtc', supportsWork: true })
    const [[, init]] = vi.mocked(customFetch).mock.calls
    const rtcConfig = JSON.parse(init!.body as string).session
    expect(rtcConfig.instructions).toContain('Inspect repo first.')
    expect(rtcConfig.tools?.map((t: { name: string }) => t.name)).toEqual([
      'submit_work',
      'get_work_status',
      'stop_work'
    ])
    await rtcSession.close()

    const wsEvents: VoiceRealtimeEvent[] = []
    const wsSession = createRealtimeSession({ ...openai, topicId }, (event) => wsEvents.push(event), 'win-1')
    const connecting = wsSession.connect(false)
    const socket = await readySocket()
    await expect(connecting).resolves.toMatchObject({ transport: 'ws', supportsWork: true })

    boundary.dispatchCommand.mockResolvedValueOnce({ mode: 'started' }).mockResolvedValueOnce({ mode: 'injected' })
    socket.receive({
      type: 'response.function_call_arguments.done',
      call_id: 'canceled',
      name: 'stop_work',
      arguments: '{}'
    })
    socket.receive({ type: 'response.done', response: { status: 'cancelled', output: [] } })
    expect(boundary.abortAndDrain).not.toHaveBeenCalled()
    socket.receive({
      type: 'response.done',
      response: {
        status: 'completed',
        output: [
          {
            type: 'function_call',
            status: 'completed',
            call_id: 'call-submit',
            name: 'submit_work',
            arguments: JSON.stringify({ instruction: 'Run pnpm test' })
          }
        ]
      }
    })
    await vi.waitFor(() =>
      expect(socket.sent).toContainEqual({
        type: 'conversation.item.create',
        item: {
          type: 'function_call_output',
          call_id: 'call-submit',
          output: JSON.stringify({ ok: true, status: 'started' })
        }
      })
    )
    expect(boundary.dispatchCommand).toHaveBeenCalledWith({
      trigger: 'submit-message',
      topicId,
      userMessageParts: [{ type: 'text', text: 'Run pnpm test' }],
      followUp: true,
      interactionWindowId: 'win-1'
    })

    await expect(wsSession.work({ action: 'submit', instruction: 'Use pnpm', mode: 'steer' })).resolves.toEqual({
      ok: true,
      status: 'steered'
    })
    expect(boundary.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ followUp: false, interactionWindowId: 'win-1' })
    )

    boundary.inspectSession.mockReturnValue({
      status: 'active',
      pendingMessageCount: 1,
      activeToolCount: 2,
      assistantMessageId: 'msg-1',
      lastTerminalStatus: 'success'
    })
    await expect(wsSession.work({ action: 'status' })).resolves.toEqual({
      ok: true,
      status: 'active',
      pendingMessageCount: 1,
      activeToolCount: 2,
      lastTerminalStatus: 'success',
      summary: 'Updated src/app.ts and tests passed.'
    })

    await expect(wsSession.work({ action: 'stop' })).resolves.toEqual({
      ok: true,
      status: 'stopped'
    })
    expect(boundary.abortAndDrain).toHaveBeenCalledWith(topicId, 'user-requested')

    socket.receive({ type: 'response.done', response: { status: 'completed', output: [] } })
    const sentBeforeTerminal = socket.sent.length
    boundary.turnListeners.forEach((listener) =>
      listener({ sessionId, assistantMessageId: 'msg-1', status: 'success', boundary: 'turn' })
    )
    expect(wsEvents).toContainEqual({
      type: 'work_update',
      status: 'success',
      summary: 'Updated src/app.ts and tests passed.',
      announce: true
    })
    expect(socket.sent.slice(sentBeforeTerminal)).toContainEqual({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '[Background agent update: success] Updated src/app.ts and tests passed.'
          }
        ]
      }
    })

    boundary.recordExternalContext.mockResolvedValue({ messageId: 'voice-msg-1', syncedToNative: true })
    const persisted = await wsSession.persist([
      { id: 't1', role: 'user', text: 'Explain <script> & fix', timestamp: 1 },
      { id: 't2', role: 'assistant', text: 'Sure, checking it now', interrupted: true, timestamp: 2 }
    ])
    expect(persisted).toEqual({ persistedMessageId: 'voice-msg-1', syncedToNative: true })
    expect(boundary.recordExternalContext).toHaveBeenCalledTimes(1)
    expect(boundary.recordExternalContext).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        displayMarkdown: expect.stringContaining('<details>'),
        modelContext: expect.stringContaining('User: Explain <script> & fix'),
        modelId: openai.modelId
      })
    )
    expect(boundary.recordExternalContext.mock.calls[0][0].displayMarkdown).toContain('&lt;script&gt; &amp; fix')
    expect(boundary.recordExternalContext.mock.calls[0][0].requestId).toMatch(/^cherry\.voice:/)
    await expect(wsSession.persist()).resolves.toEqual({})
    expect(boundary.recordExternalContext).toHaveBeenCalledTimes(1)

    await wsSession.close()
    expect(boundary.turnListeners.size).toBe(0)
  })

  it('buffers WS transcripts and persists automatically when persist() runs without renderer turns', async () => {
    const sessionId = 'agent-sess-ws'
    const wsSession = createRealtimeSession(
      { ...openai, sessionId: 'ws-persist-call', topicId: `agent-session:${sessionId}` },
      vi.fn()
    )
    await Promise.all([wsSession.connect(false), readySocket()])
    const socket = boundary.sockets.at(-1)!

    socket.receive({ type: 'input_audio_buffer.committed', item_id: 'u-1' })
    socket.receive({ type: 'response.audio_transcript.delta', item_id: 'a-1', delta: 'Working on it' })
    socket.receive({ type: 'response.audio_transcript.done', item_id: 'a-1', transcript: 'Working on it now' })

    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-1',
      transcript: 'Check build status'
    })
    boundary.recordExternalContext.mockResolvedValue({ messageId: 'voice-msg-2', syncedToNative: false })
    await expect(wsSession.persist()).resolves.toEqual({ persistedMessageId: 'voice-msg-2', syncedToNative: false })
    expect(boundary.recordExternalContext).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        requestId: 'cherry.voice:ws-persist-call',
        modelContext: expect.stringContaining('User: Check build status\nAssistant: Working on it now')
      })
    )
    await wsSession.close()
  })

  it('keeps typed and spoken turns in order during WebRTC to socket recovery and ignores late tool calls', async () => {
    vi.mocked(customFetch).mockResolvedValueOnce(Response.json({ value: 'ephemeral' }))
    const session = createRealtimeSession({ ...openai, topicId: 'agent-session:mixed' }, vi.fn())
    await session.connect()
    session.recordTurn({ id: 'a', role: 'assistant', text: 'First reply', timestamp: 2, sequence: 1 })
    session.recordTurn({ id: 'u', role: 'user', text: 'First question', timestamp: 3, sequence: 0 })
    const [, socket] = await Promise.all([session.connect(false), readySocket()])
    expect(socket.sent[0]).toMatchObject({
      session: { instructions: expect.stringContaining('User: First question\nAssistant: First reply') }
    })
    session.sendText('Typed follow-up')
    socket.receive({ type: 'response.output_audio_transcript.done', transcript: 'Second reply' })
    const closing = session.close()
    socket.receive({
      type: 'response.done',
      response: {
        status: 'completed',
        output: [{ type: 'function_call', status: 'completed', call_id: 'late', name: 'stop_work', arguments: '{}' }]
      }
    })
    await closing
    expect(boundary.abortAndDrain).not.toHaveBeenCalled()
    boundary.recordExternalContext.mockResolvedValue({ messageId: 'm', syncedToNative: true })
    await session.persist()
    expect(boundary.recordExternalContext.mock.calls[0][0].modelContext).toContain(
      'User: First question\nAssistant: First reply\nUser: Typed follow-up\nAssistant: Second reply'
    )
  })

  it('persists WebRTC synced turns on unexpected teardown and merges >200 turns cleanly without swallowing failures', async () => {
    const sessionId = 'agent-sess-crash'
    const rtcSession = createRealtimeSession(
      { ...openai, sessionId: 'rtc-crash-call', topicId: `agent-session:${sessionId}` },
      vi.fn()
    )
    vi.mocked(customFetch).mockResolvedValueOnce(new Response(JSON.stringify({ value: 'ek_live' }), { status: 200 }))
    await rtcSession.connect(true)

    for (let i = 1; i <= 205; i += 1) {
      rtcSession.recordTurn({
        id: `rtc-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        text: `Turn ${i}`,
        timestamp: i
      })
    }
    rtcSession.recordTurn({
      id: 'rtc-2',
      role: 'assistant',
      text: 'Turn 2',
      interrupted: true,
      timestamp: 2
    })

    // Writer unavailable returns persistFailed instead of masking failure as success, allowing retry.
    boundary.recordExternalContext.mockResolvedValueOnce(null)
    await expect(rtcSession.persist()).resolves.toEqual({ persistFailed: true })

    // Writer rejection also returns persistFailed and keeps transcript retryable.
    boundary.recordExternalContext.mockRejectedValueOnce(new Error('SQLite busy'))
    await expect(rtcSession.persist()).resolves.toEqual({ persistFailed: true })

    // Retry merges incremental turns with final turn and succeeds.
    boundary.recordExternalContext.mockResolvedValueOnce({ messageId: 'voice-msg-206', syncedToNative: true })
    await expect(
      rtcSession.persist([{ id: 'rtc-206', role: 'user', text: 'Final question', timestamp: 206 }], true)
    ).resolves.toEqual({ persistedMessageId: 'voice-msg-206', syncedToNative: true })

    const callArg = boundary.recordExternalContext.mock.calls.at(-1)?.[0]
    expect(callArg?.modelContext).toContain('Assistant (interrupted): Turn 2')
    expect(callArg?.modelContext).toContain('User: Turn 1')
    expect(callArg?.modelContext).toContain('User: Final question')
    await rtcSession.close()
  })
})
