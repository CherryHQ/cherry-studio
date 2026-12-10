import type { RealtimeVoiceEvent } from '../../contracts/sessions'
import {
  createGeminiLiveSession,
  createOpenAiRealtimeSession,
  createOpenAiWebRtcOfferExchange,
  createVolcengineRealtimeSession,
  VolcRealtimeEvent
} from '../index'
import {
  decodeVolcFrame,
  encodeVolcFrame,
  encodeVolcJsonFrame,
  VolcCompression,
  VolcMessageFlags,
  VolcMessageType,
  VolcSerialization
} from '../internal/volcengineProtocol'
import { createMockWsFactory } from './mockWebSocket'

describe('Realtime S2S adapters', () => {
  it('supports OpenAI Realtime WS lifecycle, barge-in, tool call, and WebRTC SDP exchange', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const session = createOpenAiRealtimeSession(
      {
        credential: { apiKey: 'sk-test' },
        voiceId: 'marin',
        tools: [{ name: 'delegate', description: 'run task', parameters: { type: 'object' } }]
      },
      { createWebSocket }
    )
    const events: RealtimeVoiceEvent[] = []
    session.subscribe((event) => events.push(event))

    await session.connect()
    const ws = sockets[0]!
    expect(ws.options?.headers?.['OpenAI-Beta']).toBeUndefined()
    expect(JSON.parse(ws.sent[0] as string)).toMatchObject({
      type: 'session.update',
      session: {
        type: 'realtime',
        output_modalities: ['audio'],
        audio: { output: { voice: 'marin' } }
      }
    })

    ws.emitMessage(JSON.stringify({ type: 'session.updated' }))
    ws.emitMessage(
      JSON.stringify({
        type: 'response.audio.delta',
        item_id: 'item-1',
        delta: 'AQID'
      })
    )
    ws.emitMessage(
      JSON.stringify({
        type: 'response.audio_transcript.delta',
        delta: 'Hello'
      })
    )
    ws.emitMessage(
      JSON.stringify({
        type: 'response.function_call_arguments.done',
        call_id: 'call-1',
        name: 'delegate',
        arguments: '{"q":"status"}'
      })
    )
    session.submitToolResult('call-1', '{"ok":true}')
    session.interrupt()

    expect(events.some((e) => e.type === 'audio' && Array.from(e.chunk.data).join(',') === '1,2,3')).toBe(true)
    expect(events.some((e) => e.type === 'tool_call' && e.call.callId === 'call-1')).toBe(true)
    expect(events.some((e) => e.type === 'barge_in' && e.stage === 'confirmed')).toBe(true)
    expect(JSON.parse(ws.sent.at(-1) as string)).toMatchObject({
      type: 'conversation.item.truncate',
      item_id: 'item-1'
    })

    await session.close()

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('v=0\r\na=answer', { status: 200 }))
    const answer = await createOpenAiWebRtcOfferExchange({ apiKey: 'sk-test' }, 'gpt-realtime', 'v=0\r\na=offer', {
      fetch: fetchMock
    })
    expect(answer).toBe('v=0\r\na=answer')
    const [offerUrl, offerInit] = fetchMock.mock.calls[0]!
    expect(offerUrl).toBe('https://api.openai.com/v1/realtime/calls')
    expect(offerInit?.body).toBeInstanceOf(FormData)
    const form = offerInit?.body as FormData
    expect(form.get('sdp')).toBe('v=0\r\na=offer')
    expect(JSON.parse(form.get('session') as string)).toEqual({
      type: 'realtime',
      model: 'gpt-realtime'
    })
  })

  it('truncates an OpenAI WS item once when interrupt(audioEndMs) follows server speech_started', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const session = createOpenAiRealtimeSession({ credential: { apiKey: 'sk-test' } }, { createWebSocket })
    const events: RealtimeVoiceEvent[] = []
    session.subscribe((event) => events.push(event))

    await session.connect()
    const ws = sockets[0]!
    ws.emitMessage(JSON.stringify({ type: 'response.created' }))
    ws.emitMessage(JSON.stringify({ type: 'response.audio.delta', item_id: 'item-1', delta: 'AQID' }))
    ws.emitMessage(JSON.stringify({ type: 'input_audio_buffer.speech_started' }))
    const sentBeforeInterrupt = ws.sent.length
    session.interrupt(320)
    session.interrupt(640)

    const sentPayloads = ws.sent.slice(sentBeforeInterrupt).map((entry) => JSON.parse(entry as string))
    expect(sentPayloads).toEqual([
      { type: 'conversation.item.truncate', item_id: 'item-1', content_index: 0, audio_end_ms: 320 }
    ])
    expect(events.filter((e) => e.type === 'barge_in')).toHaveLength(1)
    await session.close()
  })

  it('supports Gemini Live BidiGenerateContent flow', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const session = createGeminiLiveSession(
      {
        credential: { apiKey: 'gem-key' },
        voiceId: 'Aoede',
        tools: [{ name: 'lookup', description: 'Lookup data', parameters: { type: 'object' } }]
      },
      { createWebSocket }
    )
    const events: RealtimeVoiceEvent[] = []
    session.subscribe((event) => events.push(event))

    const connectPromise = session.connect()
    await vi.waitFor(() => {
      expect(sockets[0]?.sent.length).toBeGreaterThan(0)
    })
    const ws = sockets[0]!
    expect(ws.options?.headers?.['x-goog-api-key']).toBe('gem-key')
    expect(JSON.parse(ws.sent[0] as string)).toMatchObject({
      setup: {
        model: 'models/gemini-2.5-flash-native-audio-preview-12-2025',
        tools: [{ functionDeclarations: [{ name: 'lookup', behavior: 'NON_BLOCKING' }] }]
      }
    })

    // Audio/text sent before setupComplete completes are ignored cleanly.
    session.sendAudio(new Uint8Array([9]))
    expect(ws.sent).toHaveLength(1)

    ws.emitMessage(JSON.stringify({ setupComplete: {} }))
    await connectPromise
    session.sendAudio(new Uint8Array([7, 8]))
    session.sendText('hello')
    expect(JSON.parse(ws.sent[2] as string)).toEqual({ realtimeInput: { text: 'hello' } })
    ws.emitMessage(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: 'Hi Gemini', finished: true },
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQID' } }]
          },
          outputTranscription: { text: 'Hi there!', finished: true },
          turnComplete: true
        }
      })
    )
    ws.emitMessage(
      JSON.stringify({
        toolCall: { functionCalls: [{ id: 'fc-1', name: 'lookup', args: { city: 'SH' } }] }
      })
    )
    session.submitToolResult('fc-1', '{"temp":20}')

    expect(events.some((e) => e.type === 'user_transcript' && e.text === 'Hi Gemini')).toBe(true)
    expect(events.some((e) => e.type === 'audio')).toBe(true)
    expect(events.some((e) => e.type === 'turn_complete')).toBe(true)
    expect(JSON.parse(ws.sent.at(-1) as string)).toMatchObject({
      toolResponse: { functionResponses: [{ id: 'fc-1', name: 'lookup', response: { temp: 20 } }] }
    })
    await session.close()
  })

  it('supports Volcengine Realtime binary dialogue handshake, audio, and barge-in', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const session = createVolcengineRealtimeSession(
      { credential: { appId: 'app-1', accessToken: 'tok-1' }, instructions: 'Be helpful' },
      { createWebSocket }
    )
    const events: RealtimeVoiceEvent[] = []
    session.subscribe((event) => events.push(event))

    const connectPromise = session.connect()
    await vi.waitFor(() => {
      expect(sockets[0]?.sent.length).toBeGreaterThan(0)
    })
    const ws = sockets[0]!
    expect(decodeVolcFrame(ws.sent[0] as Uint8Array).event).toBe(VolcRealtimeEvent.START_CONNECTION)

    ws.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.CONNECTION_STARTED,
        json: {}
      })
    )
    const startSessionFrame = decodeVolcFrame(ws.sent[1] as Uint8Array)
    expect(startSessionFrame.event).toBe(VolcRealtimeEvent.START_SESSION)
    expect(JSON.parse(new TextDecoder().decode(startSessionFrame.payload))).toMatchObject({
      tts: { speaker: 'zh_female_vv_jupiter_bigtts' },
      dialog: {
        extra: {
          model: '1.2.1.1',
          input_mod: 'keep_alive'
        }
      }
    })

    // Audio sent before SESSION_STARTED completes is ignored.
    session.sendAudio(new Uint8Array([9, 9]))
    expect(ws.sent).toHaveLength(2)

    ws.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.SESSION_STARTED,
        sessionId: 'sess-1',
        json: {}
      })
    )
    await connectPromise
    session.sendAudio(new Uint8Array([1, 2, 3, 4]))
    expect(decodeVolcFrame(ws.sent[2] as Uint8Array).event).toBe(VolcRealtimeEvent.TASK_REQUEST)

    ws.emitMessage(
      encodeVolcFrame({
        messageType: VolcMessageType.AUDIO_ONLY_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        serialization: VolcSerialization.RAW,
        compression: VolcCompression.NONE,
        event: VolcRealtimeEvent.TTS_RESPONSE,
        sessionId: 'sess-1',
        payload: new Uint8Array([5, 6])
      })
    )
    ws.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.ASR_INFO,
        sessionId: 'sess-1',
        json: {}
      })
    )

    expect(events.some((e) => e.type === 'audio' && Array.from(e.chunk.data).join(',') === '5,6')).toBe(true)
    expect(events.some((e) => e.type === 'barge_in' && e.stage === 'confirmed')).toBe(true)
    await session.close()
  })

  it('rejects Gemini/Volcengine connect when socket closes before handshake finishes', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const gemini = createGeminiLiveSession({ credential: { apiKey: 'gem-key' } }, { createWebSocket })
    const geminiConnect = gemini.connect()
    await vi.waitFor(() => {
      expect(sockets[0]?.sent.length).toBeGreaterThan(0)
    })
    sockets[0]!.close(1006, 'dropped')
    await expect(geminiConnect).rejects.toThrow()

    const volc = createVolcengineRealtimeSession(
      { credential: { appId: 'app-1', accessToken: 'tok-1' } },
      { createWebSocket }
    )
    const volcConnect = volc.connect()
    await vi.waitFor(() => {
      expect(sockets[1]?.sent.length).toBeGreaterThan(0)
    })
    sockets[1]!.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.SESSION_FAILED,
        json: { error: 'bad config' }
      })
    )
    await expect(volcConnect).rejects.toThrow(/bad config/)
  })
})
