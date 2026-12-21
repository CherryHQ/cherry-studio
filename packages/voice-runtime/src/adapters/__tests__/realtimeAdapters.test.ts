import type { RealtimeVoiceEvent } from '../../contracts/sessions'
import {
  createGeminiLiveSession,
  createOpenAiRealtimeProtocolDriver,
  createOpenAiRealtimeSession,
  createOpenAiRealtimeSessionConfig,
  createOpenAiWebRtcOfferExchange,
  createVolcengineRealtimeSession
} from '../index'
import {
  decodeVolcFrame,
  decodeVolcFrameAsync,
  encodeVolcFrame,
  encodeVolcJsonFrame,
  VolcCompression,
  VolcMessageFlags,
  VolcMessageType,
  VolcSerialization
} from '../internal/volcengineProtocol'
import { VolcRealtimeEvent } from '../realtime/volcengineRealtime'
import { createMockWsFactory } from './mockWebSocket'

describe('Realtime S2S adapters', () => {
  it('uses semantic VAD, near-field audio and only a two-letter transcription language hint', () => {
    const config = createOpenAiRealtimeSessionConfig
    expect(config({}).audio.input).toMatchObject({
      noise_reduction: { type: 'near_field' },
      turn_detection: { type: 'semantic_vad', eagerness: 'auto' }
    })
    for (const language of ['', 'auto', 'fil-PH']) {
      expect(config({ language }).audio.input.transcription).not.toHaveProperty('language')
    }
    expect(
      config({ language: 'ZH-Hant-TW', noiseReduction: 'far_field', vadEagerness: 'low' }).audio.input
    ).toMatchObject({
      transcription: { language: 'zh' },
      noise_reduction: { type: 'far_field' },
      turn_detection: { type: 'semantic_vad', eagerness: 'low' }
    })
  })

  it.each(['stopped', 'cleared'])('only interrupts active output and releases playback on buffer %s', (end) => {
    const send = vi.fn()
    const driver = createOpenAiRealtimeProtocolDriver({}, send, 'webrtc')
    const events: RealtimeVoiceEvent[] = []
    driver.subscribe((event) => events.push(event))
    const receive = (event: unknown) => driver.handleServerMessage(JSON.stringify(event))
    const speak = () => receive({ type: 'input_audio_buffer.speech_started' })
    const interruptions = () => events.filter((event) => event.type === 'barge_in')
    speak()
    receive({ type: 'response.created', response: { id: 'r1' } })
    receive({ type: 'output_audio_buffer.started', response_id: 'r1' })
    receive({ type: 'response.done', response: { id: 'r1', status: 'completed' } })
    receive({ type: 'output_audio_buffer.' + end, response_id: 'r1' })
    speak()
    expect(interruptions()).toEqual([])
    receive({ type: 'response.created', response: { id: 'r2' } })
    receive({ type: 'output_audio_buffer.started', response_id: 'r2' })
    receive({ type: 'response.done', response: { id: 'r2', status: 'completed' } })
    speak()
    expect(interruptions()).toHaveLength(1)
    driver.interrupt()
    expect(interruptions()).toHaveLength(2)
    expect(send).not.toHaveBeenCalledWith({ type: 'response.cancel' })
  })

  it('keeps response and item identities distinct and drops empty transcripts and stale response events', () => {
    const driver = createOpenAiRealtimeProtocolDriver({}, vi.fn())
    const events: RealtimeVoiceEvent[] = []
    driver.subscribe((event) => events.push(event))
    const receive = (event: unknown) => driver.handleServerMessage(JSON.stringify(event))
    receive({ type: 'conversation.item.input_audio_transcription.completed', transcript: '  ' })
    receive({ type: 'response.created', response: { id: 'r1' } })
    receive({ type: 'response.output_audio_transcript.done', transcript: '  ' })
    receive({ type: 'response.output_item.added', response_id: 'r1', item: { id: 'a1', role: 'assistant' } })
    receive({ type: 'response.output_audio_transcript.delta', response_id: 'r1', delta: '谢谢' })
    receive({ type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: '谢谢！' })
    receive({ type: 'response.done', response: { id: 'r1', status: 'completed' } })
    receive({ type: 'response.output_audio_transcript.delta', response_id: 'r1', delta: 'late' })
    receive({ type: 'response.output_audio.delta', response_id: 'r1', item_id: 'a1', delta: 'AQI=' })
    receive({ type: 'response.created', response: { id: 'r2' } })
    receive({ type: 'response.output_audio_transcript.delta', response_id: 'r1', delta: 'stale' })
    receive({ type: 'response.done', response: { id: 'r1' } })
    receive({ type: 'response.output_audio.delta', response_id: 'r2', item_id: 'a2', delta: 'AQI=' })
    receive({ type: 'input_audio_buffer.speech_started' })
    expect(events.filter((e) => e.type === 'assistant_transcript' || e.type === 'user_transcript')).toMatchObject([
      { responseId: 'r1', itemId: 'a1', fullText: '谢谢', final: false },
      { responseId: 'r1', itemId: 'a1', fullText: '谢谢！', final: true }
    ])
    expect(events.filter((e) => e.type === 'turn_complete')).toMatchObject([{ responseId: 'r1' }])
    expect(events.filter((e) => e.type === 'audio')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'barge_in')).toMatchObject([{ responseId: 'r2', truncateItemId: 'a2' }])
  })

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
    expect(events.some((e) => e.type === 'tool_call')).toBe(false)
    ws.emitMessage(
      JSON.stringify({
        type: 'response.done',
        response: {
          status: 'completed',
          output: [
            {
              type: 'function_call',
              status: 'completed',
              call_id: 'call-1',
              name: 'delegate',
              arguments: '{"q":"status"}'
            }
          ]
        }
      })
    )
    session.submitToolResult?.('call-1', '{"ok":true}')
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

  it('truncates an OpenAI WS item once when playback feedback follows server speech_started', async () => {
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
    expect(events).toContainEqual({ type: 'barge_in', stage: 'confirmed', itemId: 'item-1', truncateItemId: 'item-1' })
    session.truncate?.('item-1', 320)
    session.truncate?.('item-1', 640)

    const sentPayloads = ws.sent.slice(sentBeforeInterrupt).map((entry) => JSON.parse(entry as string))
    expect(sentPayloads).toEqual([
      { type: 'conversation.item.truncate', item_id: 'item-1', content_index: 0, audio_end_ms: 320 }
    ])
    expect(events.filter((e) => e.type === 'barge_in')).toHaveLength(1)
    await session.close()
  })

  it.each(['cancelled', 'incomplete', 'failed'])('never dispatches stop_work from a %s response', (status) => {
    const driver = createOpenAiRealtimeProtocolDriver({}, vi.fn())
    const events: RealtimeVoiceEvent[] = []
    driver.subscribe((e) => events.push(e))
    const call = { type: 'function_call', call_id: 'stop', name: 'stop_work', arguments: '{}' }
    driver.handleServerMessage(JSON.stringify({ ...call, type: 'response.function_call_arguments.done' }))
    driver.handleServerMessage(JSON.stringify({ type: 'response.done', response: { status, output: [call] } }))
    expect(events.filter((e) => e.type === 'tool_call')).toEqual([])
  })

  it('accepts optional item status only on completed responses and waits for active audio to stop before continuing', () => {
    const send = vi.fn()
    const driver = createOpenAiRealtimeProtocolDriver({}, send, 'webrtc')
    const receive = (event: unknown) => driver.handleServerMessage(JSON.stringify(event))
    const events: RealtimeVoiceEvent[] = []
    driver.subscribe((e) => events.push(e))
    receive({ type: 'response.created' })
    receive({ type: 'output_audio_buffer.started' })
    const call = { type: 'function_call', name: 'get_work_status', arguments: '{}' }
    receive({
      type: 'response.done',
      response: {
        status: 'completed',
        output: [
          { ...call, call_id: 'ok' },
          { ...call, call_id: 'empty', name: 'stop_work', arguments: '' },
          { ...call, status: 'incomplete', call_id: 'bad' }
        ]
      }
    })
    expect(events.filter((e) => e.type === 'tool_call')).toEqual([
      { type: 'tool_call', call: { callId: 'ok', name: 'get_work_status', argumentsJson: '{}' } }
    ])
    driver.submitToolResult('ok', 'done')
    expect(send).not.toHaveBeenCalled()
    receive({ type: 'output_audio_buffer.stopped' })
    expect(send).toHaveBeenLastCalledWith({ type: 'response.create' })
  })

  it('releases a queued text turn when a manual WebRTC interrupt clears completed audio', () => {
    const send = vi.fn()
    const driver = createOpenAiRealtimeProtocolDriver({}, send, 'webrtc')
    driver.handleServerMessage(JSON.stringify({ type: 'response.created' }))
    driver.handleServerMessage(JSON.stringify({ type: 'output_audio_buffer.started' }))
    driver.handleServerMessage(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }))
    driver.sendText('instead')
    expect(send).not.toHaveBeenCalled()
    driver.interrupt()
    expect(send.mock.calls.map(([msg]) => msg.type)).toEqual([
      'output_audio_buffer.clear',
      'conversation.item.create',
      'response.create'
    ])
  })

  it('serializes text and parallel function outputs across pending and active responses', () => {
    const send = vi.fn()
    const driver = createOpenAiRealtimeProtocolDriver({}, send)
    const receive = (event: unknown) => driver.handleServerMessage(JSON.stringify(event))
    const creates = () => send.mock.calls.filter(([msg]) => msg.type === 'response.create').length
    driver.sendText('first')
    driver.sendText('second')
    receive({ type: 'response.created' })
    driver.sendText('third')
    expect(creates()).toBe(1)
    const calls = ['a', 'b'].map((call_id) => ({
      type: 'function_call',
      status: 'completed',
      call_id,
      name: 'get_work_status',
      arguments: '{}'
    }))
    receive({ type: 'response.done', response: { status: 'completed', output: calls } })
    driver.submitToolResult('b', '2')
    expect(creates()).toBe(1)
    driver.submitToolResult('a', '1')
    driver.submitToolResult('b', 'duplicate')
    expect(creates()).toBe(2)
    expect(
      send.mock.calls
        .filter(([msg]) => msg.item?.type === 'function_call_output')
        .map(([msg]) => msg.item.output)
        .sort()
    ).toEqual(['1', '2'])
    expect(
      send.mock.calls.filter(([msg]) => msg.item?.role === 'user').map(([msg]) => msg.item.content[0].text)
    ).toEqual(['first', 'second', 'third'])
  })

  it('drops audio while the socket is congested and still sends control traffic', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const session = createOpenAiRealtimeSession({ credential: { apiKey: 'test' } }, { createWebSocket })
    await session.connect()
    const ws = sockets[0]!
    ws.bufferedAmount = 1_000_000
    session.sendAudio(new Uint8Array([1, 2]))
    session.sendText('hello')
    ws.bufferedAmount = 0
    session.sendAudio(new Uint8Array([3, 4]))
    const messages = ws.sent.map((s) => JSON.parse(s as string))
    expect(messages.filter((e) => e.type === 'input_audio_buffer.append')).toEqual([
      { type: 'input_audio_buffer.append', audio: 'AwQ=' }
    ])
    expect(messages.some((e) => e.type === 'response.create')).toBe(true)
    await session.close()
  })

  it('requires a host factory for authenticated sockets instead of passing headers as subprotocols', () => {
    expect(() => createOpenAiRealtimeSession({ credential: { apiKey: 'secret' } })).toThrow(/createWebSocket/)
  })

  it('decodes a connection failure with a connect ID and rejects compressed bytes', () => {
    const frame = encodeVolcJsonFrame({
      messageType: VolcMessageType.FULL_SERVER_RESPONSE,
      flags: VolcMessageFlags.WITH_EVENT,
      event: 51,
      sessionId: 'conn-1',
      json: { error: 'denied' }
    })
    expect(new TextDecoder().decode(decodeVolcFrame(frame).payload)).toBe('{"error":"denied"}')
    frame[2] = 0x11
    expect(() => decodeVolcFrame(frame)).toThrow(/compression/i)
  })

  it('rejects a malformed gzip handshake frame immediately instead of waiting for a timeout', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const session = createVolcengineRealtimeSession(
      { credential: { appId: 'app', accessToken: 'token' } },
      { createWebSocket }
    )
    const connecting = session.connect()
    await vi.waitFor(() => expect(sockets[0]?.sent.length).toBe(1))
    sockets[0]!.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.CONNECTION_STARTED,
        compression: VolcCompression.GZIP,
        json: { ok: true }
      })
    )
    await expect(connecting).rejects.toMatchObject({
      code: 'protocol',
      message: expect.stringMatching(/invalid gzip/i)
    })
    expect(sockets[0]?.readyState).toBe(3)
  })

  it('decodes a gzip-compressed handshake failure frame and rejects with the server error', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const session = createVolcengineRealtimeSession(
      { credential: { appId: 'app', accessToken: 'token' } },
      { createWebSocket }
    )
    const connecting = session.connect()
    await vi.waitFor(() => expect(sockets[0]?.sent.length).toBe(1))
    const rawJson = new TextEncoder().encode(JSON.stringify({ error: 'denied' }))
    const compressed = new Uint8Array(
      await new Response(new Blob([rawJson]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
    )
    sockets[0]!.emitMessage(
      encodeVolcFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        serialization: VolcSerialization.JSON,
        compression: VolcCompression.GZIP,
        event: VolcRealtimeEvent.CONNECTION_FAILED,
        payload: compressed
      })
    )
    await expect(connecting).rejects.toMatchObject({ code: 'protocol', message: expect.stringMatching(/denied/) })
    expect(sockets[0]?.readyState).toBe(3)
  })

  it('supports Gemini Live BidiGenerateContent flow', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const session = createGeminiLiveSession(
      {
        credential: { apiKey: 'gem-key' },
        voiceId: 'Aoede',
        language: 'en-GB',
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
        model: 'models/gemini-3.8-live',
        generationConfig: { speechConfig: { languageCode: 'en-GB' } },
        tools: [{ functionDeclarations: [{ name: 'lookup' }] }]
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
    session.endAudioStream?.()
    expect(JSON.parse(ws.sent.at(-1) as string)).toEqual({ realtimeInput: { audioStreamEnd: true } })
    ws.emitMessage(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: ' ', finished: true },
          outputTranscription: { text: ' ', finished: true },
          turnComplete: true
        }
      })
    )
    expect(events.some((e) => e.type === 'user_transcript' || e.type === 'assistant_transcript')).toBe(false)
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
        toolCall: {
          functionCalls: [
            { id: 'fc-1', name: 'lookup', args: { city: 'SH' } },
            { id: 'fc-2', name: 'lookup' }
          ]
        }
      })
    )
    ws.emitMessage(JSON.stringify({ toolCallCancellation: { ids: ['fc-2'] } }))
    session.submitToolResult?.('fc-1', '{"temp":20}')
    session.submitToolResult?.('fc-2', '{"temp":10}')

    expect(events.some((e) => e.type === 'user_transcript' && e.text === 'Hi Gemini')).toBe(true)
    expect(events.some((e) => e.type === 'audio')).toBe(true)
    expect(events.some((e) => e.type === 'turn_complete')).toBe(true)
    expect(JSON.parse(ws.sent.at(-1) as string)).toMatchObject({
      toolResponse: { functionResponses: [{ id: 'fc-1', name: 'lookup', response: { temp: 20 } }] }
    })
    await session.close()
  })

  it.each(['gemini-2.5-flash-native-audio-preview-12-2025', 'gemini-3.1-flash-live-preview'])(
    'omits unsupported speech language for %s',
    async (model) => {
      const { sockets, createWebSocket } = createMockWsFactory()
      const session = createGeminiLiveSession(
        {
          credential: { apiKey: 'key' },
          model,
          language: 'zh-CN',
          tools: [{ name: 'lookup', description: '', parameters: {} }]
        },
        { createWebSocket }
      )
      const connected = session.connect()
      await vi.waitFor(() => expect(sockets[0]?.sent.length).toBe(1))
      const ws = sockets[0]!
      const { setup } = JSON.parse(ws.sent[0] as string)
      expect(setup.generationConfig.speechConfig).not.toHaveProperty('languageCode')
      if (model.startsWith('gemini-2.5')) expect(setup.tools[0].functionDeclarations[0].behavior).toBe('NON_BLOCKING')
      ws.emitMessage(JSON.stringify({ setupComplete: {} }))
      await connected
      await session.close()
    }
  )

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

  it('emits protocol errors on malformed base64 audio instead of throwing out of WebSocket handlers', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const openai = createOpenAiRealtimeSession({ credential: { apiKey: 'sk-test' } }, { createWebSocket })
    const openaiEvents: RealtimeVoiceEvent[] = []
    openai.subscribe((e) => openaiEvents.push(e))
    await openai.connect()
    expect(() =>
      sockets[0]!.emitMessage(
        JSON.stringify({ type: 'response.audio.delta', delta: '%%%not-base64%%%', item_id: 'a-1' })
      )
    ).not.toThrow()
    expect(openaiEvents.some((e) => e.type === 'error' && e.error.code === 'protocol')).toBe(true)
    await openai.close()

    const gemini = createGeminiLiveSession({ credential: { apiKey: 'gem-key' } }, { createWebSocket })
    const geminiEvents: RealtimeVoiceEvent[] = []
    gemini.subscribe((e) => geminiEvents.push(e))
    const connectPromise = gemini.connect()
    await vi.waitFor(() => expect(sockets[1]?.sent.length).toBeGreaterThan(0))
    sockets[1]!.emitMessage(JSON.stringify({ setupComplete: {} }))
    await connectPromise
    expect(() =>
      sockets[1]!.emitMessage(
        JSON.stringify({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: '%%%bad%%%' } }] }
          }
        })
      )
    ).not.toThrow()
    expect(geminiEvents.some((e) => e.type === 'error' && e.error.code === 'protocol')).toBe(true)
    await gemini.close()
  })

  it('keeps an open Gemini Live user input transcript intact across assistant turnComplete', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const gemini = createGeminiLiveSession({ credential: { apiKey: 'gem-key' } }, { createWebSocket })
    const events: RealtimeVoiceEvent[] = []
    gemini.subscribe((e) => events.push(e))
    const connectPromise = gemini.connect()
    await vi.waitFor(() => expect(sockets[0]?.sent.length).toBeGreaterThan(0))
    sockets[0]!.emitMessage(JSON.stringify({ setupComplete: {} }))
    await connectPromise

    sockets[0]!.emitMessage(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: 'Previous answer', finished: true },
          inputTranscription: { text: 'Please check ', finished: false }
        }
      })
    )
    sockets[0]!.emitMessage(JSON.stringify({ serverContent: { turnComplete: true } }))
    sockets[0]!.emitMessage(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: 'the logs', finished: true }
        }
      })
    )

    const finalUserTurns = events.filter((e) => e.type === 'user_transcript' && e.final)
    expect(finalUserTurns).toEqual([{ type: 'user_transcript', text: 'Please check the logs', final: true }])
    await gemini.close()
  })

  it('keeps new overlapping Gemini Live user input open across turnComplete and finalizes pre-assistant trailing fragments', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()
    const gemini = createGeminiLiveSession({ credential: { apiKey: 'gem-key' } }, { createWebSocket })
    const events: RealtimeVoiceEvent[] = []
    gemini.subscribe((e) => events.push(e))
    const connectPromise = gemini.connect()
    await vi.waitFor(() => expect(sockets[0]?.sent.length).toBeGreaterThan(0))
    sockets[0]!.emitMessage(JSON.stringify({ setupComplete: {} }))
    await connectPromise

    // Pre-assistant user utterance whose trailing chunk arrives alongside assistant output without `finished`.
    sockets[0]!.emitMessage(JSON.stringify({ serverContent: { inputTranscription: { text: 'Check ' } } }))
    sockets[0]!.emitMessage(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: 'Checking now.', finished: true },
          inputTranscription: { text: 'the logs' }
        }
      })
    )
    sockets[0]!.emitMessage(JSON.stringify({ serverContent: { turnComplete: true } }))

    // New user utterance that starts AFTER assistant output begins must stay open across the assistant's turnComplete.
    sockets[0]!.emitMessage(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: 'Here is what I found.', finished: true }
        }
      })
    )
    sockets[0]!.emitMessage(JSON.stringify({ serverContent: { inputTranscription: { text: 'Wait, ' } } }))
    sockets[0]!.emitMessage(JSON.stringify({ serverContent: { turnComplete: true } }))
    sockets[0]!.emitMessage(
      JSON.stringify({ serverContent: { inputTranscription: { text: 'check tests first', finished: true } } })
    )

    const finalUserTurns = events.filter((e) => e.type === 'user_transcript' && e.final)
    expect(finalUserTurns).toEqual([
      { type: 'user_transcript', text: 'Check the logs', final: true },
      { type: 'user_transcript', text: 'Wait, check tests first', final: true }
    ])
    await gemini.close()
  })

  it('generates request/connect UUIDs when globalThis.crypto is absent (React Native / Hermes)', async () => {
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true })
    try {
      const { sockets, createWebSocket } = createMockWsFactory()
      const session = createVolcengineRealtimeSession({ credential: { apiKey: 'v3-key' } }, { createWebSocket })
      const connecting = session.connect()
      await vi.waitFor(() => expect(sockets[0]?.sent.length).toBeGreaterThan(0))
      expect(sockets[0]?.options?.headers?.['X-Api-Connect-Id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      )
      sockets[0]!.emitMessage(
        encodeVolcJsonFrame({
          messageType: VolcMessageType.FULL_SERVER_RESPONSE,
          flags: VolcMessageFlags.WITH_EVENT,
          event: VolcRealtimeEvent.CONNECTION_STARTED,
          json: {}
        })
      )
      sockets[0]!.emitMessage(
        encodeVolcJsonFrame({
          messageType: VolcMessageType.FULL_SERVER_RESPONSE,
          flags: VolcMessageFlags.WITH_EVENT,
          event: VolcRealtimeEvent.SESSION_STARTED,
          sessionId: 'sess-no-crypto',
          json: {}
        })
      )
      await connecting
      await session.close()
    } finally {
      if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto)
    }
  })

  it('surfaces OpenAI failed responses and input transcription failures while releasing response state', () => {
    const sent: unknown[] = []
    const driver = createOpenAiRealtimeProtocolDriver({}, (payload) => sent.push(payload), 'webrtc')
    const events: RealtimeVoiceEvent[] = []
    driver.subscribe((e) => events.push(e))

    driver.handleServerMessage(JSON.stringify({ type: 'response.created', response: { id: 'resp-fail' } }))
    driver.handleServerMessage(
      JSON.stringify({
        type: 'response.done',
        response: {
          id: 'resp-fail',
          status: 'failed',
          status_details: { error: { message: 'rate limit exceeded' } },
          output: [{ type: 'function_call', call_id: 'c-1', name: 'submit_work', arguments: '{}' }]
        }
      })
    )
    driver.handleServerMessage(
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.failed',
        error: { message: 'audio too short' }
      })
    )

    const errorMessages = events.filter((e) => e.type === 'error').map((e) => e.error.message)
    expect(errorMessages).toEqual(['rate limit exceeded', 'audio too short'])
    expect(events.some((e) => e.type === 'tool_call')).toBe(false)
    expect(events.some((e) => e.type === 'turn_complete')).toBe(true)
    expect(events.at(-2)).toEqual({ type: 'phase', phase: 'listening' })
  })

  it('surfaces Volcengine event 599 DialogCommonError and decodes bounded gzip frames', async () => {
    const payloadJson = new TextEncoder().encode(JSON.stringify({ content: 'hello gzip' }))
    const compressed = new Uint8Array(
      await new Response(new Blob([payloadJson]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
    )
    const gzipFrame = encodeVolcFrame({
      messageType: VolcMessageType.FULL_SERVER_RESPONSE,
      flags: VolcMessageFlags.WITH_EVENT,
      serialization: VolcSerialization.JSON,
      compression: VolcCompression.GZIP,
      event: VolcRealtimeEvent.CHAT_RESPONSE,
      sessionId: 'sess-1',
      payload: compressed
    })
    const decoded = await decodeVolcFrameAsync(gzipFrame)
    expect(new TextDecoder().decode(decoded.payload)).toBe('{"content":"hello gzip"}')
    await expect(decodeVolcFrameAsync(gzipFrame, 4)).rejects.toMatchObject({ code: 'protocol' })

    const { sockets, createWebSocket } = createMockWsFactory()
    const session = createVolcengineRealtimeSession(
      { credential: { appId: 'app-1', accessToken: 'tok-1' } },
      { createWebSocket }
    )
    const events: RealtimeVoiceEvent[] = []
    session.subscribe((e) => events.push(e))
    const connectPromise = session.connect()
    await vi.waitFor(() => expect(sockets[0]?.sent.length).toBeGreaterThan(0))
    sockets[0]!.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.CONNECTION_STARTED,
        json: {}
      })
    )
    sockets[0]!.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.SESSION_STARTED,
        sessionId: 'sess-1',
        json: {}
      })
    )
    await connectPromise

    sockets[0]!.emitMessage(gzipFrame)
    sockets[0]!.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.DIALOG_COMMON_ERROR,
        sessionId: 'sess-1',
        json: { status_code: 45000001, message: 'quota exceeded' }
      })
    )
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'assistant_transcript' && e.fullText === 'hello gzip')).toBe(true)
      expect(events.some((e) => e.type === 'error' && e.error.message === 'quota exceeded')).toBe(true)
    })
    await session.close()
  })

  it('supports Volcengine Realtime new-console X-Api-Key auth without appId and preserves legacy appId auth', async () => {
    const { sockets, createWebSocket } = createMockWsFactory()

    const newConsole = createVolcengineRealtimeSession({ credential: { apiKey: 'v3-api-key' } }, { createWebSocket })
    const connectNew = newConsole.connect()
    await vi.waitFor(() => expect(sockets[0]?.sent.length).toBeGreaterThan(0))
    expect(sockets[0]?.options?.headers).toMatchObject({
      'X-Api-Key': 'v3-api-key',
      'X-Api-Resource-Id': 'volc.speech.dialog',
      'X-Api-App-Key': 'PlgvMymc7f3tQnJ6'
    })
    expect(sockets[0]?.options?.headers?.['X-Api-App-ID']).toBeUndefined()
    expect(sockets[0]?.options?.headers?.['X-Api-Access-Key']).toBeUndefined()
    sockets[0]!.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.CONNECTION_STARTED,
        json: {}
      })
    )
    sockets[0]!.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.SESSION_STARTED,
        sessionId: 'sess-new',
        json: {}
      })
    )
    await connectNew
    await newConsole.close()

    const legacy = createVolcengineRealtimeSession(
      { credential: { appId: 'legacy-app', accessToken: 'legacy-token' } },
      { createWebSocket }
    )
    const connectLegacy = legacy.connect()
    await vi.waitFor(() => expect(sockets[1]?.sent.length).toBeGreaterThan(0))
    expect(sockets[1]?.options?.headers).toMatchObject({
      'X-Api-App-ID': 'legacy-app',
      'X-Api-Access-Key': 'legacy-token',
      'X-Api-Resource-Id': 'volc.speech.dialog'
    })
    expect(sockets[1]?.options?.headers?.['X-Api-Key']).toBeUndefined()
    sockets[1]!.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.CONNECTION_STARTED,
        json: {}
      })
    )
    sockets[1]!.emitMessage(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_SERVER_RESPONSE,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.SESSION_STARTED,
        sessionId: 'sess-legacy',
        json: {}
      })
    )
    await connectLegacy
    await legacy.close()

    expect(() => createVolcengineRealtimeSession({ credential: {} }, { createWebSocket })).toThrow(/apiKey/)
  })
})
