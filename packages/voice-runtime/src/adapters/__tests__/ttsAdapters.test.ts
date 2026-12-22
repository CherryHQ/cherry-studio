import {
  createElevenLabsTtsAdapter,
  createMiniMaxTtsAdapter,
  createOpenAiTtsAdapter,
  createVolcengineTtsAdapter
} from '../index'

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    }
  })
}

describe('TTS adapters', () => {
  it('streams OpenAI PCM16 audio chunks and reports native 24 kHz metadata even when 16 kHz is requested', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(streamFromChunks([new Uint8Array([1, 2]), new Uint8Array([3, 4])]), {
        status: 200
      })
    )

    const adapter = createOpenAiTtsAdapter({ apiKey: 'sk-test' }, { fetch: fetchMock })
    const chunks = []
    for await (const chunk of adapter.synthesizeStream({ text: 'Hello world', voiceId: 'marin', sampleRate: 16000 })) {
      chunks.push(chunk)
    }

    expect(chunks).toHaveLength(2)
    expect(chunks[0]?.encoding).toBe('pcm16')
    expect(chunks[0]?.sampleRate).toBe(24000)
    expect(chunks[0]?.pcmFormat?.sampleRate).toBe(24000)
    expect(Array.from(chunks[1]?.data ?? [])).toEqual([3, 4])
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.openai.com/v1/audio/speech',
      expect.objectContaining({ redirect: 'error' })
    )
  })

  it('decodes MiniMax SSE hex chunks and skips status=2 terminal packet', async () => {
    const encoder = new TextEncoder()
    const sse =
      'data: {"base_resp":{"status_code":0},"data":{"audio":"0a0b0c","status":1}}\n\n' +
      'data: {"base_resp":{"status_code":0},"data":{"audio":"deadbeef","status":2}}\n\n'
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(streamFromChunks([encoder.encode(sse)]), { status: 200 }))

    const adapter = createMiniMaxTtsAdapter({ apiKey: 'mm-key', region: 'cn' }, { fetch: fetchMock })
    const chunks = []
    for await (const chunk of adapter.synthesizeStream({
      text: '你好',
      voiceId: 'female-shaonv'
    })) {
      chunks.push(chunk)
    }

    expect(chunks).toHaveLength(1)
    expect(Array.from(chunks[0]?.data ?? [])).toEqual([0x0a, 0x0b, 0x0c])
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      stream_options?: { exclude_aggregated_audio?: boolean }
    }
    expect(body.stream_options).toEqual({ exclude_aggregated_audio: true })
  })

  it('yields MiniMax audio when a short text arrives in a single status=2 frame', async () => {
    const encoder = new TextEncoder()
    const sse = 'data: {"base_resp":{"status_code":0},"data":{"audio":"010203","status":2}}\n\n'
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(streamFromChunks([encoder.encode(sse)]), { status: 200 }))

    const adapter = createMiniMaxTtsAdapter({ apiKey: 'mm-key', region: 'cn' }, { fetch: fetchMock })
    const chunks = []
    for await (const chunk of adapter.synthesizeStream({
      text: '嗨',
      voiceId: 'female-shaonv'
    })) {
      chunks.push(chunk)
    }

    expect(chunks).toHaveLength(1)
    expect(Array.from(chunks[0]?.data ?? [])).toEqual([0x01, 0x02, 0x03])
  })

  it('surfaces MiniMax API errors inside SSE payloads', async () => {
    const encoder = new TextEncoder()
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          streamFromChunks([encoder.encode('data: {"base_resp":{"status_code":1004,"status_msg":"bad key"}}\n\n')]),
          { status: 200 }
        )
      )
    const adapter = createMiniMaxTtsAdapter({ apiKey: 'bad' }, { fetch: fetchMock })
    const collect = async () => {
      const chunks = []
      for await (const chunk of adapter.synthesizeStream({ text: 'hi', voiceId: 'v1' })) {
        chunks.push(chunk)
      }
      return chunks
    }
    await expect(collect()).rejects.toThrow(/bad key/)
  })

  it('streams ElevenLabs PCM audio with xi-api-key and rejects unauthorized responses', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(streamFromChunks([new Uint8Array([9, 8, 7, 6])]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: { message: 'Invalid API key' } }), { status: 401 }))
    const adapter = createElevenLabsTtsAdapter({ apiKey: 'el-key' }, { fetch: fetchMock })
    const chunks = []
    for await (const chunk of adapter.synthesizeStream({ text: 'Hi', voiceId: 'voice-1' })) {
      chunks.push(chunk)
    }
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.elevenlabs.io/v1/text-to-speech/voice-1/stream?output_format=pcm_24000',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({
          'xi-api-key': 'el-key'
        })
      })
    )
    expect(Array.from(chunks[0]?.data ?? [])).toEqual([9, 8, 7, 6])

    const collectUnauthorized = async () => {
      const received = []
      for await (const chunk of adapter.synthesizeStream({ text: 'Hi', voiceId: 'voice-1' })) {
        received.push(chunk)
      }
      return received
    }
    await expect(collectUnauthorized()).rejects.toMatchObject({ code: 'unauthorized', statusCode: 401 })
  })

  it('streams Volcengine HTTP V3 base64 PCM chunks', async () => {
    const encoder = new TextEncoder()
    // "AQID" = [1, 2, 3]
    const ndjson = '{"code":0,"data":"AQID"}\n{"code":20000000,"data":null}\n'
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(streamFromChunks([encoder.encode(ndjson)]), { status: 200 }))
    const adapter = createVolcengineTtsAdapter({ appId: 'app-1', accessToken: 'tok-1' }, { fetch: fetchMock })
    const chunks = []
    for await (const chunk of adapter.synthesizeStream({
      text: '测试',
      voiceId: 'zh_female_vv_uranus_bigtts'
    })) {
      chunks.push(chunk)
    }
    expect(chunks).toHaveLength(1)
    expect(Array.from(chunks[0]?.data ?? [])).toEqual([1, 2, 3])
  })

  it('supports Volcengine HTTP V3 new-console X-Api-Key without appId', async () => {
    const encoder = new TextEncoder()
    const ndjson = '{"code":0,"data":"AQID"}\n{"code":20000000,"data":null}\n'
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(streamFromChunks([encoder.encode(ndjson)]), { status: 200 }))
    const adapter = createVolcengineTtsAdapter({ apiKey: 'v3-api-key' }, { fetch: fetchMock })
    const chunks = []
    for await (const chunk of adapter.synthesizeStream({
      text: '测试新版密钥',
      voiceId: 'zh_female_vv_uranus_bigtts'
    })) {
      chunks.push(chunk)
    }
    expect(chunks).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
      expect.objectContaining({
        redirect: 'error',
        headers: expect.objectContaining({
          'X-Api-Key': 'v3-api-key'
        })
      })
    )
  })

  it('defaults Volcengine V3 resourceId to seed-tts-2.0 for 2.0 models and rejects incompatible model/voice pairs', async () => {
    const encoder = new TextEncoder()
    const ndjson = '{"code":0,"data":"AQID"}\n{"code":20000000,"data":null}\n'
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(streamFromChunks([encoder.encode(ndjson)]), { status: 200 }))
    const adapter = createVolcengineTtsAdapter({ appId: 'app-1', accessToken: 'tok-1' }, { fetch: fetchMock })

    for (const model of ['seed-tts-2.0', 'doubao-tts-bigmodel']) {
      fetchMock.mockResolvedValueOnce(new Response(streamFromChunks([encoder.encode(ndjson)]), { status: 200 }))
      const chunks = []
      for await (const chunk of adapter.synthesizeStream({
        model,
        text: '测试 2.0',
        voiceId: 'zh_female_vv_uranus_bigtts'
      })) {
        chunks.push(chunk)
      }
      expect(chunks).toHaveLength(1)
      expect(fetchMock).toHaveBeenLastCalledWith(
        'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
        expect.objectContaining({
          headers: expect.objectContaining({ 'X-Api-Resource-Id': 'seed-tts-2.0' })
        })
      )
    }

    const drain = async (model: string, voiceId: string) => {
      const received = []
      for await (const chunk of adapter.synthesizeStream({ model, text: 'bad', voiceId })) {
        received.push(chunk)
      }
      return received
    }
    await expect(drain('seed-tts-1.1', 'zh_female_vv_uranus_bigtts')).rejects.toMatchObject({ code: 'invalid-voice' })
    await expect(drain('seed-tts-2.0', 'zh_female_cancan_mars_bigtts')).rejects.toMatchObject({ code: 'invalid-voice' })
  })
})
