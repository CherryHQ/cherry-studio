import { classifyGeminiVoiceModel, classifyOpenAiVoiceModel, discoverVoiceModels, discoverVoiceVoices } from '../index'

describe('voice discovery', () => {
  it('classifies voice models accurately and ignores chat-only models', () => {
    expect(classifyOpenAiVoiceModel('realtime-embedding')).toEqual([])
    expect(classifyOpenAiVoiceModel('gpt-realtime-caption')).toEqual([])
    expect(classifyOpenAiVoiceModel('openai/gpt-4o-mini-realtime-preview-2024-12-17')).toEqual(['realtime-s2s'])
    expect(classifyOpenAiVoiceModel('gpt-realtime-whisper')).toEqual([])
    expect(classifyOpenAiVoiceModel('gpt-realtime-translate')).toEqual([])
    expect(classifyOpenAiVoiceModel('gpt-live-transcribe')).toEqual([])
    expect(classifyOpenAiVoiceModel('gpt-realtime-1.5')).toEqual(['realtime-s2s'])
    expect(classifyOpenAiVoiceModel('gpt-4o-mini-tts')).toEqual(['tts-stream', 'tts-batch'])
    expect(classifyOpenAiVoiceModel('gpt-4o-transcribe')).toEqual(['stt-batch'])
    expect(classifyOpenAiVoiceModel('whisper-1')).toEqual(['stt-batch'])
    expect(classifyOpenAiVoiceModel('gpt-4o')).toEqual([])

    expect(classifyGeminiVoiceModel('gemini-2.5-flash-live', ['bidiGenerateContent'])).toEqual(['realtime-s2s'])
    expect(classifyGeminiVoiceModel('gemini-transcribe-live-1', ['bidiGenerateContent'])).toEqual([])
    expect(classifyGeminiVoiceModel('gemini-4-live-translate', ['bidiGenerateContent'])).toEqual([])
    expect(classifyGeminiVoiceModel('gemini-2.5-pro-preview-tts', ['generateContent'])).toEqual([])
    expect(classifyGeminiVoiceModel('gemini-2.5-pro', ['generateContent'])).toEqual([])
  })

  it('discovers OpenAI voice models independently from /models', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { id: 'gpt-4o' },
            { id: 'gpt-realtime-1.5' },
            { id: 'gpt-4o-mini-tts' },
            { id: 'gpt-4o-transcribe' },
            { id: 'whisper-large-v3' }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )

    const models = await discoverVoiceModels(
      { vendorId: 'openai', credential: { apiKey: 'sk-test' } },
      { fetch: fetchMock }
    )
    const ids = models.map((m) => m.id)
    expect(ids).toContain('gpt-realtime-1.5')
    expect(ids).toContain('gpt-4o-mini-tts')
    expect(ids).toContain('gpt-4o-transcribe')
    expect(ids).toContain('whisper-large-v3')
    expect(ids).not.toContain('gpt-4o')
  })

  it('discovers Gemini realtime models across pages using x-goog-api-key header', async () => {
    const calls: Array<{ url: string; headers: HeadersInit | undefined }> = []
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      calls.push({ url: String(url), headers: init?.headers })
      if (String(url).includes('pageToken=p2')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-3.8-live',
                displayName: 'Gemini 3.8 Live',
                supportedGenerationMethods: ['bidiGenerateContent']
              },
              {
                name: 'models/gemini-transcribe-live-1',
                displayName: 'Gemini Transcribe Live',
                supportedGenerationMethods: ['bidiGenerateContent']
              },
              {
                name: 'models/gemini-2.5-pro-preview-tts',
                displayName: 'Gemini 2.5 Pro TTS',
                supportedGenerationMethods: ['generateContent']
              }
            ]
          }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-flash-native-audio-latest',
              displayName: 'Gemini Native Audio',
              supportedGenerationMethods: ['bidiGenerateContent']
            },
            {
              name: 'models/gemini-2.5-flash',
              supportedGenerationMethods: ['generateContent']
            }
          ],
          nextPageToken: 'p2'
        }),
        { status: 200 }
      )
    })

    const models = await discoverVoiceModels(
      { vendorId: 'gemini', credential: { apiKey: 'gem-key' } },
      { fetch: fetchMock }
    )

    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models')
    expect(calls[0]?.headers).toMatchObject({ 'x-goog-api-key': 'gem-key' })
    expect(models.some((m) => m.id === 'gemini-2.5-flash-native-audio-latest')).toBe(true)
    expect(models.some((m) => m.id === 'gemini-3.8-live')).toBe(true)
    expect(models.some((m) => m.id === 'gemini-transcribe-live-1')).toBe(false)
    expect(models.some((m) => m.id === 'gemini-2.5-pro-preview-tts')).toBe(false)
    expect(models.some((m) => m.id === 'gemini-2.5-flash')).toBe(false)
  })

  it('rejects repeated Gemini pagination tokens', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ models: [], nextPageToken: 'loop' }), { status: 200 })
    )
    await expect(
      discoverVoiceModels({ vendorId: 'gemini', credential: { apiKey: 'gem-key' } }, { fetch: fetchMock })
    ).rejects.toThrow(/repeated page token/i)
  })

  it('discovers ElevenLabs models and voices and MiniMax cloned/system voices', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const target = String(url)
      if (target.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify([
            { model_id: 'eleven_v3', name: 'Eleven v3', can_do_text_to_speech: true },
            { model_id: 'scribe_v2', name: 'Scribe v2', can_do_text_to_speech: false }
          ]),
          { status: 200 }
        )
      }
      if (target.endsWith('/v1/voices')) {
        return new Response(
          JSON.stringify({
            voices: [
              {
                voice_id: 'custom-1',
                name: 'My Cloned Voice',
                category: 'cloned',
                labels: { gender: 'female', language: 'en' }
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (target.endsWith('/v1/get_voice')) {
        return new Response(
          JSON.stringify({
            base_resp: { status_code: 0, status_msg: 'success' },
            voice_cloning: [{ voice_id: 'clone-zh-1', voice_name: 'Cloned Voice' }],
            system_voice: [{ voice_id: 'male-qn-qingse', voice_name: 'Qingse' }]
          }),
          { status: 200 }
        )
      }
      throw new Error(`Unexpected URL: ${target}`)
    })

    const elModels = await discoverVoiceModels(
      { vendorId: 'elevenlabs', credential: { apiKey: 'el-key' } },
      { fetch: fetchMock }
    )
    expect(elModels.some((m) => m.id === 'eleven_v3')).toBe(true)
    expect(elModels.some((m) => m.id === 'scribe_v2')).toBe(false)

    const elVoices = await discoverVoiceVoices(
      { vendorId: 'elevenlabs', credential: { apiKey: 'el-key' } },
      { fetch: fetchMock }
    )
    expect(elVoices).toHaveLength(1)
    expect(elVoices[0]).toMatchObject({ id: 'custom-1', category: 'cloned' })

    const mmVoices = await discoverVoiceVoices(
      { vendorId: 'minimax', credential: { apiKey: 'mm-key', region: 'global' } },
      { fetch: fetchMock }
    )
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://api.minimax.io/v1/get_voice',
      expect.objectContaining({ method: 'POST' })
    )
    expect(mmVoices.some((v) => v.id === 'clone-zh-1' && v.category === 'cloned')).toBe(true)

    const volcModels = await discoverVoiceModels({
      vendorId: 'volcengine',
      credential: { appId: 'app', accessToken: 'tok' }
    })
    expect(volcModels.some((m) => m.id === 'doubao-realtime')).toBe(true)
  })
})
