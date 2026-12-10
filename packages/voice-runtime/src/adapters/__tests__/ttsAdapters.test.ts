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
  it('streams OpenAI PCM16 audio chunks', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(streamFromChunks([new Uint8Array([1, 2]), new Uint8Array([3, 4])]), {
        status: 200
      })
    )

    const adapter = createOpenAiTtsAdapter({ apiKey: 'sk-test' }, { fetch: fetchMock })
    const chunks = []
    for await (const chunk of adapter.synthesizeStream({ text: 'Hello world', voiceId: 'marin' })) {
      chunks.push(chunk)
    }

    expect(chunks).toHaveLength(2)
    expect(chunks[0]?.encoding).toBe('pcm16')
    expect(chunks[0]?.pcmFormat?.sampleRate).toBe(24000)
    expect(Array.from(chunks[1]?.data ?? [])).toEqual([3, 4])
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

  it('streams ElevenLabs PCM audio with xi-api-key', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(streamFromChunks([new Uint8Array([9, 8, 7, 6])]), { status: 200 }))
    const adapter = createElevenLabsTtsAdapter({ apiKey: 'el-key' }, { fetch: fetchMock })
    const chunks = []
    for await (const chunk of adapter.synthesizeStream({ text: 'Hi', voiceId: 'voice-1' })) {
      chunks.push(chunk)
    }
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.elevenlabs.io/v1/text-to-speech/voice-1/stream?output_format=pcm_24000',
      expect.objectContaining({ method: 'POST' })
    )
    expect(Array.from(chunks[0]?.data ?? [])).toEqual([9, 8, 7, 6])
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
        headers: expect.objectContaining({
          'X-Api-Key': 'v3-api-key'
        })
      })
    )
  })
})
