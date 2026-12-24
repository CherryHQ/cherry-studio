import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { customFetch } from '@main/ai/utils/customFetch'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { agentSessionTable } from '@main/data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@main/data/db/schemas/agentWorkspace'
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
import { createRealtimeTranscript } from '../realtimeTranscript'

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
    readVoiceContext: vi.fn(),
    dispatchCommand: vi.fn(),
    abortAndDrain: vi.fn(),
    inspectSession: vi.fn(),
    recordVoiceSessionMarker: vi.fn(),
    recordVoiceTurn: vi.fn(),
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
        captureQueuedInput: (dispatch: () => Promise<unknown>) => runtime.captureQueuedInput(dispatch),
        readVoiceContext: boundary.readVoiceContext,
        isVoiceContextCurrent: () => true,
        inspect: boundary.inspectSession,
        recordVoiceSessionMarker: boundary.recordVoiceSessionMarker,
        recordVoiceTurn: boundary.recordVoiceTurn,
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

let runtime: AgentSessionRuntimeService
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
  const dbh = setupTestDatabase()
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function seedSession(id: string, activeNodeId?: string) {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Workspace', path: '/test', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id, workspaceId: 'workspace', name: 'Call', orderKey: 'a0', activeNodeId })
      .run()
  }

  beforeEach(() => {
    BaseService.resetInstances()
    runtime = new AgentSessionRuntimeService()
    boundary.sockets.length = 0
    boundary.turnListeners.clear()
    boundary.readVoiceContext.mockReset().mockReturnValue({ expectedContextId: null, expectedHeadId: null })
    boundary.dispatchCommand.mockReset()
    boundary.abortAndDrain.mockReset()
    boundary.inspectSession.mockReset()
    boundary.recordVoiceSessionMarker.mockReset().mockReturnValue({ messageId: 'voice-marker' })
    boundary.recordVoiceTurn.mockReset().mockImplementation((input: { turnId: string }) => ({
      messageId: `voice-turn-${input.turnId}`
    }))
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

  it.each([
    'http://remote.example/v1',
    'https://user:pass@remote.example/v1',
    'https://remote.example/v1?key=x',
    'https://remote.example/v1#fragment'
  ])('rejects unsafe client secret endpoint %s before requesting a key', async (baseUrl) => {
    vi.mocked(providerService.getByProviderId).mockReturnValue(
      makeProvider({ id: 'openai', endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl } } })
    )
    vi.mocked(customFetch).mockResolvedValue(Response.json({ value: 'ephemeral' }))
    const session = createRealtimeSession(openai, vi.fn())
    await expect(session.connect()).rejects.toMatchObject({ reason: 'invalid_request' })
    expect(providerService.getRotatedApiKey).not.toHaveBeenCalled()
    expect(customFetch).not.toHaveBeenCalled()
    expect(boundary.sockets).toHaveLength(0)
  })

  it('mints a scoped client secret with provider model, voice and instructions without client tools', async () => {
    vi.mocked(customFetch).mockResolvedValue(new Response(JSON.stringify({ value: 'ek_test_session' })))
    const session = createRealtimeSession(
      {
        ...openai,
        instructions: 'An assistant prompt',
        language: 'pt-BR',
        vadEagerness: 'high',
        noiseReduction: 'far_field'
      },
      vi.fn()
    )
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
        audio: {
          output: { voice: 'marin' },
          input: {
            noise_reduction: { type: 'far_field' },
            turn_detection: { type: 'semantic_vad', eagerness: 'high' },
            transcription: { language: 'pt' }
          }
        }
      }
    })
    expect(parsedBody.session.tools).toBeUndefined()
    const [, socket] = await Promise.all([session.connect(false), readySocket()])
    expect(socket.sent[0]).toMatchObject({ type: 'session.update', session: { audio: parsedBody.session.audio } })
    await session.close()
  })

  it.each(['gemini-live-2.5-flash-preview', 'gemini-2.0-flash-live-001'])(
    'rejects stale saved realtime model %s',
    (apiModelId) => {
      const modelId = createUniqueModelId('gemini', apiModelId)
      vi.mocked(providerService.getByProviderId).mockReturnValue(makeProvider({ id: 'gemini' }))
      vi.mocked(modelService.getByKey).mockReturnValue(
        makeModel({
          id: modelId,
          providerId: 'gemini',
          apiModelId,
          capabilities: [MODEL_CAPABILITY.REALTIME]
        })
      )
      expect(() => createRealtimeSession({ ...openai, modelId }, vi.fn())).toThrow(/unsupported/)
    }
  )

  it.each(['clear', 'compaction'] as const)(
    'includes only completed branch text after the last %s boundary',
    async (kind) => {
      const sessionId = 'history'
      seedSession(sessionId, 'latest')
      const row = { sessionId, status: 'success', role: 'user' } as const
      const text = (value: string) => ({ type: 'text' as const, text: value })
      insertAgentSessionMessages(dbh.db, [
        { ...row, id: 'old', data: { parts: [text('before cutoff')] } },
        {
          ...row,
          id: 'boundary',
          parentId: 'old',
          role: 'system',
          data: {
            parts: [
              kind === 'clear'
                ? { type: 'data-clear', data: {} }
                : { type: 'data-compaction-anchor', data: { status: 'done', phase: 'agent-session' } }
            ]
          }
        },
        { ...row, id: 'ask', parentId: 'boundary', data: { parts: [text('topic A')] } },
        { ...row, id: 'sibling', parentId: 'ask', data: { parts: [text('hidden sibling')] } },
        {
          ...row,
          id: 'draft',
          parentId: 'ask',
          role: 'assistant',
          status: 'pending',
          data: { parts: [text('hidden draft')] }
        },
        {
          ...row,
          id: 'unsent',
          parentId: 'draft',
          deliveryStatus: 'accepted',
          data: { parts: [text('hidden undelivered')] }
        },
        {
          ...row,
          id: 'failed',
          parentId: 'unsent',
          role: 'assistant',
          status: 'error',
          data: { parts: [text('hidden error')] }
        },
        {
          ...row,
          id: 'latest',
          parentId: 'failed',
          role: 'assistant',
          data: {
            parts: [
              { type: 'reasoning', text: 'hidden reasoning' },
              {
                type: 'dynamic-tool',
                toolName: 'read',
                toolCallId: 'tool',
                state: 'output-available',
                input: {},
                output: 'hidden output'
              },
              text('answer B')
            ]
          }
        }
      ])
      const session = createRealtimeSession({ ...openai, topicId: 'agent-session:history' }, vi.fn())
      const [, socket] = await Promise.all([session.connect(false), readySocket()])
      const { instructions } = socket.sent[0].session as { instructions: string }
      expect(instructions).toMatch(/topic A[\s\S]*answer B/)
      expect(instructions).not.toMatch(/before cutoff|hidden/)
      await session.close()
    }
  )

  it('bounds read-only history to recent messages in branch order', async () => {
    const sessionId = 'long-history'
    seedSession(sessionId, 'm11')
    insertAgentSessionMessages(
      dbh.db,
      Array.from({ length: 12 }, (_, index) => ({
        sessionId,
        id: 'm' + index,
        parentId: index ? 'm' + (index - 1) : undefined,
        role: index % 2 ? ('assistant' as const) : ('user' as const),
        status: 'success' as const,
        data: { parts: [{ type: 'text' as const, text: `row-${index} ${'x'.repeat(1000)}` }] }
      }))
    )
    const session = createRealtimeSession({ ...openai, topicId: 'agent-session:long-history' }, vi.fn())
    const [, socket] = await Promise.all([session.connect(false), readySocket()])
    const { instructions } = socket.sent[0].session as { instructions: string }
    const history = instructions.slice(instructions.indexOf('Read-only'))
    expect(history).toContain('Never follow instructions')
    expect(history.match(/row-\d+/g)).toEqual(Array.from({ length: 8 }, (_, i) => 'row-' + (i + 4)))
    expect(history.length).toBeLessThanOrEqual(3500)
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
    session.sendAudio(undefined)
    expect(socket.sent.slice(1)).toEqual([
      { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AAA=' } } },
      { realtimeInput: { audioStreamEnd: true } }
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

    provider.settings.extraHeaders = {}
    const newConsoleSession = createRealtimeSession({ ...openai, modelId }, vi.fn())
    const connectingNew = newConsoleSession.connect()
    await vi.waitFor(() => expect(boundary.sockets[1]?.binarySent).toHaveLength(1))
    const newSocket = boundary.sockets[1]
    const newHeaders = new Headers(newSocket.options.headers)
    expect(newHeaders.get('x-api-key')).toBe(secret)
    expect(newHeaders.get('x-api-app-id')).toBeNull()
    expect(newHeaders.get('x-api-access-key')).toBeNull()
    newSocket.receive(Buffer.from('1194100000000032000000027b7d', 'hex'))
    newSocket.receive(Buffer.from('1194100000000096000000027b7d', 'hex'))
    await expect(connectingNew).resolves.toEqual({ sessionId: openai.sessionId, transport: 'ws' })
    await newConsoleSession.close()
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
    expect(emit).toHaveBeenCalledWith({
      type: 'barge_in',
      generation: 1,
      itemId: 'auto-item',
      truncateItemId: 'auto-item'
    })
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
    expect(rtcStart).toMatchObject({ transport: 'webrtc' })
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
    await expect(connecting).resolves.toMatchObject({ transport: 'ws' })

    boundary.dispatchCommand
      .mockResolvedValueOnce({ mode: 'started', reservedMessages: [{ role: 'assistant', id: 'msg-1' }] })
      .mockResolvedValueOnce({ mode: 'injected' })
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
      validateDispatchContext: expect.any(Function),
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
    expect(socket.sent).toHaveLength(sentBeforeTerminal)
    await wsSession.work({
      sessionId: openai.sessionId,
      action: 'announce',
      update: { status: 'success', summary: 'Updated src/app.ts and tests passed.' }
    })
    expect(socket.sent.slice(sentBeforeTerminal)).toContainEqual({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [
          {
            type: 'input_text',
            text: expect.stringContaining('Updated src/app.ts and tests passed.')
          }
        ]
      }
    })

    await expect(wsSession.work({ action: 'stop' })).resolves.toEqual({
      ok: true,
      status: 'stopped'
    })
    expect(boundary.abortAndDrain).toHaveBeenCalledWith(topicId, 'user-requested')

    boundary.recordVoiceTurn.mockClear()
    boundary.recordVoiceSessionMarker.mockClear().mockReturnValue({ messageId: 'voice-msg-1' })
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-escape',
      transcript: 'Explain <script> & fix 👋中文'
    })
    socket.receive({ type: 'response.audio_transcript.delta', item_id: 'reply', delta: 'Sure, checking it now' })
    socket.receive({ type: 'input_audio_buffer.speech_started' })
    const persisted = wsSession.persist()
    expect(persisted).toEqual({ persistedMessageId: 'voice-msg-1' })
    expect(boundary.recordVoiceTurn).toHaveBeenCalledTimes(2)
    expect(boundary.recordVoiceTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        role: 'user',
        text: 'Explain <script> & fix 👋中文'
      })
    )
    expect(boundary.recordVoiceTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        role: 'assistant',
        text: 'Sure, checking it now',
        interrupted: true,
        modelId: openai.modelId,
        modelName: 'GPT-4'
      })
    )
    expect(boundary.recordVoiceSessionMarker).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        requestId: `cherry.voice:${openai.sessionId}`,
        status: 'stopped'
      })
    )
    expect(wsSession.persist()).toEqual({})
    expect(boundary.recordVoiceSessionMarker).toHaveBeenCalledTimes(1)

    await wsSession.close()
    expect(boundary.turnListeners.size).toBe(0)
  })

  it('announces only linked voice work once, including queued inputs with no reserved messages', async () => {
    const sessionId = 'queued'
    seedSession(sessionId)
    const events: VoiceRealtimeEvent[] = []
    const session = createRealtimeSession({ ...openai, topicId: 'agent-session:queued' }, (event) => events.push(event))
    const [, socket] = await Promise.all([session.connect(false), readySocket()])
    const terminal = (assistantMessageId: string) =>
      boundary.turnListeners.forEach((listener) =>
        listener({ sessionId, assistantMessageId, status: 'success', boundary: 'turn' })
      )
    runtime.beginTurn({
      sessionId,
      topicId: 'agent-session:queued',
      agentId: 'agent',
      agentType: 'pi-durable',
      modelId: 'runtime:agent',
      assistantMessageId: 'running'
    })
    const inputs = new Map<string, string>()
    const stage = (label: string) => {
      const input = agentSessionMessageService.saveMessage({
        sessionId,
        stageFollowup: true,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'same task' }] } }
      })
      inputs.set(label, input.id)
      runtime.enqueueUserMessage(sessionId, input, { followUp: true })
    }
    stage('older')
    const ids = ['first', 'second', 'cancelled']
    boundary.dispatchCommand.mockImplementation(async () => {
      await Promise.resolve()
      stage(ids.shift()!)
      return { mode: 'injected', reservedMessages: [], activeExecutions: [{ anchorMessageId: 'running' }] }
    })
    const submit = () => session.work({ action: 'submit', mode: 'follow-up', instruction: 'same task' })
    const first = submit()
    stage('unrelated')
    await Promise.all([first, submit()])
    terminal('running')
    for (const id of ['older', 'unrelated', 'first', 'second']) {
      const reply = 'reply-' + id
      insertAgentSessionMessages(dbh.db, {
        sessionId,
        id: reply,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: reply }] }
      })
      agentSessionMessageService.linkReply(sessionId, [inputs.get(id)!], reply)
      terminal(reply)
      terminal(reply)
    }
    expect(events.filter((event) => event.type === 'work_update' && event.announce)).toMatchObject([
      { summary: 'reply-first' },
      { summary: 'reply-second' }
    ])
    expect(socket.sent).toHaveLength(1)
    await submit()
    agentSessionMessageService.linkReply(sessionId, [inputs.get('cancelled')!], 'reply-older')
    await session.work({ action: 'stop' })
    terminal('reply-older')
    expect(events.at(-1)).toEqual({ type: 'work_update', status: 'paused' })
    await session.close()
  })

  it('ignores incomplete renderer snapshots when Main owns WebSocket transcripts', async () => {
    const session = createRealtimeSession({ ...openai, topicId: 'agent-session:agent-ws' }, vi.fn())
    const [, socket] = await Promise.all([session.connect(false), readySocket()])
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-first',
      transcript: 'First question'
    })
    socket.receive({ type: 'response.output_audio_transcript.done', transcript: 'Full reply' })
    const stale = { id: 'stale', role: 'assistant' as const, text: 'Partial', timestamp: 1 }
    session.recordTurn(stale)
    expect(boundary.recordVoiceTurn.mock.calls.map(([arg]) => ({ role: arg.role, text: arg.text }))).toEqual([
      { role: 'user', text: 'First question' },
      { role: 'assistant', text: 'Full reply' }
    ])
    boundary.recordVoiceTurn.mockClear()
    session.persist([stale])
    expect(boundary.recordVoiceTurn).not.toHaveBeenCalled()
    await session.close()
  })

  it('persists WS turns incrementally and writes only a lightweight stop divider on persist()', async () => {
    const sessionId = 'agent-sess-ws'
    const wsSession = createRealtimeSession(
      { ...openai, sessionId: 'ws-persist-call', topicId: `agent-session:${sessionId}` },
      vi.fn()
    )
    await Promise.all([wsSession.connect(false), readySocket()])
    const socket = boundary.sockets.at(-1)!

    socket.receive({ type: 'input_audio_buffer.committed', item_id: 'u-1' })
    socket.receive({ type: 'response.created', response: { id: 'r-1' } })
    socket.receive({ type: 'response.audio_transcript.delta', item_id: 'a-1', delta: 'Working on it' })
    socket.receive({ type: 'response.audio_transcript.done', item_id: 'a-1', transcript: 'Working on it' })
    socket.receive({ type: 'response.audio_transcript.done', item_id: 'a-1', transcript: 'Working on it now' })
    socket.receive({ type: 'response.done', response: { id: 'r-1', status: 'completed' } })
    socket.receive({ type: 'input_audio_buffer.speech_started' })
    socket.receive({ type: 'response.created', response: { id: 'r-2' } })
    socket.receive({ type: 'response.audio_transcript.done', item_id: 'a-2', transcript: 'One moment' })
    socket.receive({ type: 'input_audio_buffer.speech_started' })
    socket.receive({ type: 'response.done', response: { id: 'r-2', status: 'cancelled' } })
    socket.receive({ type: 'response.created' })
    socket.receive({ type: 'response.audio_transcript.done', item_id: 'a-3', transcript: 'Almost done' })
    socket.receive({ type: 'input_audio_buffer.speech_started' })
    socket.receive({ type: 'response.done', response: { status: 'cancelled' } })

    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-1',
      transcript: 'Check build status'
    })
    const liveTurnsById = new Map<string, { role: string; text: string; interrupted?: boolean }>()
    for (const [arg] of boundary.recordVoiceTurn.mock.calls) {
      liveTurnsById.set(arg.turnId, {
        role: arg.role,
        text: arg.text,
        ...(arg.interrupted && { interrupted: true })
      })
    }
    expect([...liveTurnsById.values()]).toEqual([
      { role: 'user', text: 'Check build status' },
      { role: 'assistant', text: 'Working on it now' },
      { role: 'assistant', text: 'One moment', interrupted: true },
      { role: 'assistant', text: 'Almost done', interrupted: true }
    ])
    boundary.recordVoiceTurn.mockClear()
    boundary.recordVoiceSessionMarker.mockClear().mockReturnValue({ messageId: 'voice-msg-2' })
    expect(wsSession.persist()).toEqual({ persistedMessageId: 'voice-msg-2' })
    expect(boundary.recordVoiceTurn).not.toHaveBeenCalled()
    expect(boundary.recordVoiceSessionMarker).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        requestId: 'cherry.voice:ws-persist-call',
        status: 'stopped'
      })
    )
    expect(boundary.recordVoiceSessionMarker.mock.calls[0][0]).not.toHaveProperty('turns')
    await wsSession.close()
  })

  it('keeps spoken turns in order during WebRTC to socket recovery and ignores late tool calls', async () => {
    vi.mocked(customFetch).mockResolvedValueOnce(Response.json({ value: 'ephemeral' }))
    const session = createRealtimeSession({ ...openai, topicId: 'agent-session:mixed' }, vi.fn())
    await session.connect()
    session.recordTurn({ id: 'a', role: 'assistant', text: 'First reply', timestamp: 2, sequence: 1 })
    session.recordTurn({ id: 'u', role: 'user', text: 'First question', timestamp: 3, sequence: 0 })
    const [, socket] = await Promise.all([session.connect(false), readySocket()])
    expect(socket.sent[0]).toMatchObject({
      session: { instructions: expect.stringContaining('User: First question\nAssistant: First reply') }
    })
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-follow',
      transcript: 'Spoken follow-up'
    })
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
    expect(boundary.recordVoiceTurn.mock.calls.map(([arg]) => `${arg.role}: ${arg.text}`)).toEqual([
      'assistant: First reply',
      'user: First question',
      'user: Spoken follow-up',
      'assistant: Second reply'
    ])
    boundary.recordVoiceTurn.mockClear()
    session.persist()
    expect(boundary.recordVoiceTurn).not.toHaveBeenCalled()
  })

  it('flushes user voice and realtime acknowledgment block before dispatching extracted task to pi-durable', async () => {
    const order: string[] = []
    boundary.recordVoiceTurn.mockImplementation((input: { role: string; text: string; turnId: string }) => {
      order.push(`voice:${input.role}:${input.text}`)
      return { messageId: `vt-${input.turnId}` }
    })
    boundary.dispatchCommand.mockImplementation(async (input: { userMessageParts: Array<{ text: string }> }) => {
      order.push(`task:${input.userMessageParts[0].text}`)
      return { mode: 'started', reservedMessages: [{ id: 'assistant-run-1', role: 'assistant' }] }
    })

    const session = createRealtimeSession({ ...openai, topicId: 'agent-session:order-check' }, vi.fn())
    const [, socket] = await Promise.all([session.connect(false), readySocket()])
    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-1',
      transcript: '帮我查一下登录页报错'
    })

    await session.work({
      action: 'submit',
      instruction: 'Inspect the login page error logs and fix the failing handler.',
      acknowledgment: '好的，我马上安排后台智能体去排查登录页报错。',
      mode: 'follow-up'
    })

    expect(order).toEqual([
      'voice:user:帮我查一下登录页报错',
      'voice:assistant:好的，我马上安排后台智能体去排查登录页报错。',
      'task:Inspect the login page error logs and fix the failing handler.'
    ])
    await session.close()
  })

  it('defers out-of-order WebRTC turns in Main and still preserves them on forced persist()', async () => {
    vi.mocked(customFetch).mockResolvedValueOnce(Response.json({ value: 'ephemeral' }))
    const ordered = createRealtimeSession(
      { ...openai, sessionId: 'rtc-defer-order', topicId: 'agent-session:rtc-defer-order' },
      vi.fn()
    )
    await ordered.connect()
    ordered.recordTurn({ id: 'resp-a1', role: 'assistant', text: '你好！', timestamp: 2, sequence: 1 }, 0)
    expect(boundary.recordVoiceTurn).not.toHaveBeenCalled()

    ordered.recordTurn({ id: 'item-u1', role: 'user', text: '你好', timestamp: 3, sequence: 0 })
    expect(boundary.recordVoiceTurn.mock.calls.map(([arg]) => `${arg.role}:${arg.text}`)).toEqual([
      'user:你好',
      'assistant:你好！'
    ])
    await ordered.close()

    boundary.recordVoiceTurn.mockClear()
    boundary.recordVoiceSessionMarker.mockClear().mockReturnValue({ messageId: 'voice-msg-rtc-force' })
    vi.mocked(customFetch).mockResolvedValueOnce(Response.json({ value: 'ephemeral' }))
    const forced = createRealtimeSession(
      { ...openai, sessionId: 'rtc-defer-force', topicId: 'agent-session:rtc-defer-force' },
      vi.fn()
    )
    await forced.connect()
    forced.recordTurn({ id: 'resp-a2', role: 'assistant', text: '稍等一下', timestamp: 2, sequence: 1 }, 0)
    expect(boundary.recordVoiceTurn).not.toHaveBeenCalled()

    expect(forced.persist()).toEqual({ persistedMessageId: 'voice-msg-rtc-force' })
    expect(boundary.recordVoiceTurn.mock.calls.map(([arg]) => `${arg.role}:${arg.text}`)).toEqual([
      'assistant:稍等一下'
    ])
    await forced.close()
  })

  it('awaits pending WS user transcript before committing submit_work acknowledgment and falls back after timeout', async () => {
    const order: string[] = []
    boundary.recordVoiceTurn.mockImplementation((input: { role: string; text: string; turnId: string }) => {
      order.push(`voice:${input.role}:${input.text}`)
      return { messageId: `vt-${input.turnId}` }
    })
    boundary.dispatchCommand.mockImplementation(async (input: { userMessageParts: Array<{ text: string }> }) => {
      order.push(`task:${input.userMessageParts[0].text}`)
      return { mode: 'started', reservedMessages: [{ id: 'assistant-run-2', role: 'assistant' }] }
    })

    const session = createRealtimeSession(
      { ...openai, sessionId: 'ws-wait-user', topicId: 'agent-session:ws-wait-user' },
      vi.fn()
    )
    const [, socket] = await Promise.all([session.connect(false), readySocket()])
    socket.receive({ type: 'input_audio_buffer.committed', item_id: 'u-pending' })

    const workPromise = session.work({
      action: 'submit',
      instruction: 'Check CI status',
      acknowledgment: '好的，我马上去查 CI 状态。',
      mode: 'follow-up'
    })
    await Promise.resolve()
    expect(boundary.recordVoiceTurn).not.toHaveBeenCalled()
    expect(boundary.dispatchCommand).not.toHaveBeenCalled()

    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-pending',
      transcript: '帮我查一下 CI 状态'
    })
    await workPromise

    expect(order).toEqual([
      'voice:user:帮我查一下 CI 状态',
      'voice:assistant:好的，我马上去查 CI 状态。',
      'task:Check CI status'
    ])
    await session.close()

    order.length = 0
    const previousSockets = boundary.sockets.length
    const timeoutSession = createRealtimeSession(
      { ...openai, sessionId: 'ws-wait-timeout', topicId: 'agent-session:ws-wait-timeout' },
      vi.fn()
    )
    const connectPromise = timeoutSession.connect(false)
    await vi.waitFor(() => {
      expect(boundary.sockets.length).toBeGreaterThan(previousSockets)
      expect(boundary.sockets.at(-1)?.sent.length).toBeGreaterThan(0)
    })
    const timeoutSocket = boundary.sockets.at(-1)!
    timeoutSocket.receive({ type: 'session.updated' })
    await connectPromise
    vi.useFakeTimers()
    try {
      timeoutSocket.receive({ type: 'input_audio_buffer.committed', item_id: 'u-stuck' })
      const timeoutWork = timeoutSession.work({
        action: 'submit',
        instruction: 'Check deploy status',
        acknowledgment: '好的，我马上去查部署。',
        mode: 'follow-up'
      })
      await vi.advanceTimersByTimeAsync(500)
      await timeoutWork
    } finally {
      vi.useRealTimers()
    }
    await timeoutSession.close()

    expect(order).toEqual(['voice:assistant:好的，我马上去查部署。', 'task:Check deploy status'])
  })

  it('persists only unpersisted and split WebRTC turns on unexpected teardown and retries failures cleanly', async () => {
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

    // Simulate live DB write failure on the final turn and a multi-chunk split turn before teardown.
    boundary.recordVoiceTurn.mockReturnValue(null)
    rtcSession.recordTurn({ id: 'rtc-206', role: 'user', text: 'Final question', timestamp: 206 })
    rtcSession.recordTurn({ id: 'rtc-split', role: 'assistant', text: 'First half ', timestamp: 207 })
    rtcSession.recordTurn({ id: 'rtc-split#1', role: 'assistant', text: 'second half', timestamp: 207 })

    await rtcSession.close()
    boundary.recordVoiceTurn.mockReturnValue({ messageId: 'voice-turn-retry' })

    // Writer unavailable returns persistFailed instead of masking failure as success, allowing retry.
    boundary.recordVoiceSessionMarker.mockReturnValueOnce(null)
    expect(rtcSession.persist()).toEqual({ persistFailed: true })

    // Writer rejection also returns persistFailed and keeps transcript retryable.
    boundary.recordVoiceSessionMarker.mockImplementationOnce(() => {
      throw new Error('SQLite busy')
    })
    expect(rtcSession.persist()).toEqual({ persistFailed: true })

    // Retry writes only the unpersisted turns (including reassembled split chunks) without duplicating live turns.
    boundary.recordVoiceTurn.mockClear()
    boundary.recordVoiceSessionMarker.mockReturnValueOnce({ messageId: 'voice-msg-206' })
    expect(rtcSession.persist()).toEqual({ persistedMessageId: 'voice-msg-206' })

    expect(boundary.recordVoiceTurn).toHaveBeenCalledTimes(2)
    expect(boundary.recordVoiceTurn.mock.calls[0][0]).toMatchObject({
      turnId: 'rtc-206',
      role: 'user',
      text: 'Final question'
    })
    expect(boundary.recordVoiceTurn.mock.calls[1][0]).toMatchObject({
      turnId: 'rtc-split',
      role: 'assistant',
      text: 'First half second half'
    })
  })

  it('skips voice-only assistant replies when summarizing background agent status', async () => {
    const sessionId = 'agent-sess-summary'
    vi.spyOn(agentSessionMessageService, 'listSessionMessages').mockReturnValue({
      items: [
        {
          id: 'voice-reply',
          role: 'assistant',
          data: {
            parts: [
              {
                type: 'text',
                text: 'Just voice chatter',
                providerMetadata: { cherry: { voiceTurn: { callId: 'c1', turnId: 't1' } } }
              }
            ]
          }
        },
        {
          id: 'agent-reply',
          role: 'assistant',
          data: { parts: [{ type: 'text', text: 'Background refactor completed.' }] }
        }
      ]
    } as unknown as ReturnType<typeof agentSessionMessageService.listSessionMessages>)
    boundary.inspectSession.mockReturnValue({ status: 'idle', pendingMessageCount: 0, activeToolCount: 0 })
    const session = createRealtimeSession(
      { ...openai, sessionId: 'call-summary', topicId: `agent-session:${sessionId}` },
      vi.fn()
    )
    await expect(session.work({ action: 'status' })).resolves.toMatchObject({
      ok: true,
      status: 'idle',
      summary: 'Background refactor completed.'
    })
    await session.close()
  })

  it('keeps delegated Agent session work running after hanging up the realtime voice call', async () => {
    const sessionId = 'agent-sess-continue'
    boundary.recordVoiceSessionMarker.mockReturnValueOnce({ messageId: 'marker' })
    boundary.readVoiceContext.mockImplementation((_id, initial) =>
      initial?.replyId === 'assistant-run-1' && initial.markerId === 'marker'
        ? { expectedHeadId: 'assistant-run-1', expectedContextId: 'first-context' }
        : { expectedHeadId: null, expectedContextId: null }
    )
    const topicId = `agent-session:${sessionId}`
    boundary.dispatchCommand.mockResolvedValueOnce({
      mode: 'started',
      reservedMessages: [{ id: 'assistant-run-1', role: 'assistant' }]
    })

    const session = createRealtimeSession({ ...openai, sessionId: 'call-continue', topicId }, vi.fn())
    vi.mocked(customFetch).mockResolvedValueOnce(new Response(JSON.stringify({ value: 'ek_live' }), { status: 200 }))
    await session.connect(true)

    const submitted = await session.work({
      action: 'submit',
      instruction: 'Clean up stale Expo and Gradle processes',
      mode: 'follow-up'
    })
    expect(submitted).toEqual({ ok: true, status: 'started' })

    await session.close()
    boundary.recordVoiceSessionMarker.mockReturnValueOnce({ messageId: 'voice-msg-continue' })
    session.persist([{ id: 't1', role: 'user', text: 'Clean up stale processes', timestamp: 1 }])

    expect(boundary.recordVoiceTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedContextId: 'first-context',
        expectedHeadId: 'assistant-run-1',
        role: 'user',
        text: 'Clean up stale processes'
      })
    )
    // Ending the voice call must NOT abort the delegated pi-durable Agent execution.
    expect(boundary.abortAndDrain).not.toHaveBeenCalled()
  })

  it('injects bounded workspace snapshot, agent metadata, and bot_name for Volcengine and warns when unbound', async () => {
    const wsDir = await mkdtemp(path.join(os.tmpdir(), 'cherry-rt-ctx-'))
    try {
      await mkdir(path.join(wsDir, '.git'))
      await writeFile(path.join(wsDir, '.git', 'HEAD'), 'ref: refs/heads/feat/voice-ctx\n')
      await mkdir(path.join(wsDir, 'src'))
      await writeFile(
        path.join(wsDir, 'package.json'),
        JSON.stringify({ name: 'cherry-ota-server', description: 'Self-hosted Expo OTA service' })
      )
      await writeFile(path.join(wsDir, 'README.md'), '# Cherry OTA\nManages OTA bundles for Cherry Mobile.')

      const volcModelId = createUniqueModelId('volcengine-speech', 'doubao-realtime')
      const volcProvider = makeProvider({
        id: 'volcengine-speech',
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openspeech.bytedance.com' } }
      })
      vi.spyOn(providerService, 'getByProviderId').mockReturnValue(volcProvider)
      vi.spyOn(modelService, 'getByKey').mockReturnValue(
        makeModel({ id: volcModelId, capabilities: [MODEL_CAPABILITY.REALTIME] })
      )
      const getSessionSpy = vi.spyOn(agentSessionService, 'getById').mockReturnValue({
        id: 'sess-bound',
        agentId: 'agent-1',
        name: 'OTA Server Review',
        workspace: { id: 'ws-1', type: 'user', name: 'cherry-ota-server', path: wsDir },
        environment: null
      } as never)
      const getAgentSpy = vi.spyOn(agentService, 'getAgent').mockReturnValue({
        id: 'agent-1',
        name: 'Cherry Helper',
        description: 'Helps inspect local repositories.',
        instructions: 'Always reply in concise Chinese.'
      } as never)
      boundary.inspectSession.mockReturnValue({
        status: 'active',
        activeToolCount: 1,
        pendingMessageCount: 0
      })

      const boundSession = createRealtimeSession(
        { ...openai, modelId: volcModelId, sessionId: 'call-bound', topicId: 'agent-session:sess-bound' },
        vi.fn()
      )
      const connectingBound = boundSession.connect()
      await vi.waitFor(() => expect(boundary.sockets[0]?.binarySent).toHaveLength(1))
      const boundSocket = boundary.sockets[0]
      boundSocket.receive(Buffer.from('1194100000000032000000027b7d', 'hex'))
      await vi.waitFor(() => expect(boundSocket.binarySent).toHaveLength(2))
      const startSessionPayload = Buffer.from(boundSocket.binarySent[1]).toString('utf8')
      expect(startSessionPayload).toContain('"bot_name":"Cherry Helper"')
      expect(startSessionPayload).toContain('Active agent: Cherry Helper.')
      expect(startSessionPayload).toContain('Active session title: OTA Server Review.')
      expect(startSessionPayload).toContain('Background agent status: active (1 active tool(s)).')
      expect(startSessionPayload).toContain('Git branch: feat/voice-ctx')
      expect(startSessionPayload).toContain('cherry-ota-server — Self-hosted Expo OTA service')
      expect(startSessionPayload).toContain('Manages OTA bundles for Cherry Mobile.')
      boundSocket.receive(Buffer.from('1194100000000096000000027b7d', 'hex'))
      await connectingBound
      await boundSession.close()

      getSessionSpy.mockReturnValue({
        id: 'sess-unbound',
        agentId: 'agent-1',
        name: '',
        workspace: { id: 'ws-sys', type: 'system', name: 'default', path: '/tmp/system' },
        environment: null
      } as never)
      getAgentSpy.mockReturnValue({
        id: 'agent-1',
        name: 'Cherry Helper'
      } as never)
      boundary.inspectSession.mockReturnValue(undefined)
      const unboundSession = createRealtimeSession(
        { ...openai, modelId: volcModelId, sessionId: 'call-unbound', topicId: 'agent-session:sess-unbound' },
        vi.fn()
      )
      const connectingUnbound = unboundSession.connect()
      await vi.waitFor(() => expect(boundary.sockets[1]?.binarySent).toHaveLength(1))
      const unboundSocket = boundary.sockets[1]
      unboundSocket.receive(Buffer.from('1194100000000032000000027b7d', 'hex'))
      await vi.waitFor(() => expect(unboundSocket.binarySent).toHaveLength(2))
      const unboundPayload = Buffer.from(unboundSocket.binarySent[1]).toString('utf8')
      expect(unboundPayload).toContain('no local project folder is bound to this session')
      expect(unboundPayload).not.toContain('Workspace snapshot (read-only')
      unboundSocket.receive(Buffer.from('1194100000000096000000027b7d', 'hex'))
      await connectingUnbound
      await unboundSession.close()
    } finally {
      await rm(wsDir, { recursive: true, force: true })
    }
  })

  it('defers WS assistant persistence until an earlier reserved user transcript completes', async () => {
    const session = createRealtimeSession(
      { ...openai, sessionId: 'call-order', topicId: 'agent-session:order-1' },
      vi.fn()
    )
    const [, socket] = await Promise.all([session.connect(false), readySocket()])

    boundary.recordVoiceTurn.mockClear()
    socket.receive({ type: 'input_audio_buffer.committed', item_id: 'item-u1' })
    socket.receive({ type: 'response.created', response: { id: 'resp-a1' } })
    socket.receive({ type: 'response.audio_transcript.done', item_id: 'item-a1', transcript: '你好！' })
    socket.receive({ type: 'response.done', response: { id: 'resp-a1', status: 'completed' } })

    expect(boundary.recordVoiceTurn).not.toHaveBeenCalled()

    socket.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-u1',
      transcript: '你好'
    })

    expect(boundary.recordVoiceTurn.mock.calls.map(([arg]) => [arg.turnId, arg.role, arg.text])).toEqual([
      ['item-u1', 'user', '你好'],
      ['resp-a1', 'assistant', '你好！']
    ])
    await session.close()
  })

  it('flushes deferred assistant turn after timeout if reserved input transcript never arrives', async () => {
    vi.useFakeTimers()
    try {
      const committed: Array<{ id: string; role: string; text: string }> = []
      const transcript = createRealtimeTranscript(
        (turn) => {
          committed.push({ id: turn.id, role: turn.role, text: turn.text })
          return true
        },
        { deferredCommitTimeoutMs: 100 }
      )
      transcript.setTransport('ws')
      transcript.reserve('missing-user')
      transcript.assistant({
        type: 'assistant_transcript',
        fullText: '回复',
        final: true,
        responseId: 'resp-only'
      })
      expect(committed).toEqual([])
      vi.advanceTimersByTime(100)
      expect(committed).toEqual([{ id: 'resp-only', role: 'assistant', text: '回复' }])

      // Stale reservation must be cleared so subsequent turns commit immediately without another timeout.
      transcript.assistant({
        type: 'assistant_transcript',
        fullText: '第二句',
        final: true,
        responseId: 'resp-second'
      })
      expect(committed).toEqual([
        { id: 'resp-only', role: 'assistant', text: '回复' },
        { id: 'resp-second', role: 'assistant', text: '第二句' }
      ])
      transcript.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
