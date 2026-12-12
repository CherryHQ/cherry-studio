import { beforeEach, describe, expect, it, vi } from 'vitest'

import { customFetch } from '@main/ai/utils/customFetch'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { SpeechInputKind, SpeechOutputKind, TranscriptionInputKind, type SpeechTextEvent } from '@shared/ai/voice'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { ENDPOINT_TYPE, MODEL_CAPABILITY, createUniqueModelId } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import {
  getCloudVoiceStatus,
  listCloudVoices,
  resolveCloudSpeechCapabilities,
  resolveCloudSpeechConfiguration,
  resolveCloudTranscriptionCapabilities,
  startCloudSpeech,
  startCloudTranscription
} from '../cloudAdapters'

vi.mock('@main/data/services/ModelService', () => ({ modelService: { getByKey: vi.fn() } }))
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { getByProviderId: vi.fn(), getAuthConfig: vi.fn(), getApiKeys: vi.fn(), getRotatedApiKey: vi.fn() }
}))
vi.mock('@main/ai/utils/customFetch', () => ({ customFetch: vi.fn() }))

const fetchMock = vi.mocked(customFetch)
const ttsModel = 'relay::custom-voice'
const key = 'resolved-key'
const speechOptions = { voice: 'alloy' }

function pcmResponse(...chunks: Uint8Array[]): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      }
    })
  )
}

function configure(
  providerId: string,
  apiModelId: string,
  capability:
    | typeof MODEL_CAPABILITY.AUDIO_GENERATION
    | typeof MODEL_CAPABILITY.AUDIO_TRANSCRIPT
    | typeof MODEL_CAPABILITY.REALTIME,
  baseUrl: string,
  extraHeaders?: Record<string, string>
) {
  const endpoint =
    capability === MODEL_CAPABILITY.AUDIO_GENERATION
      ? ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH
      : capability === MODEL_CAPABILITY.AUDIO_TRANSCRIPT
        ? ENDPOINT_TYPE.OPENAI_AUDIO_TRANSCRIPTION
        : ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  vi.mocked(providerService.getByProviderId).mockReturnValue(
    makeProvider({
      id: providerId,
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://chat.example/v1' },
        [endpoint]: { baseUrl }
      },
      ...(extraHeaders && { settings: { ...makeProvider().settings, extraHeaders } })
    })
  )
  const id = createUniqueModelId(providerId, apiModelId)
  vi.mocked(modelService.getByKey).mockReturnValue(
    makeModel({
      id,
      providerId,
      apiModelId,
      capabilities: [capability],
      endpointTypes: [endpoint]
    })
  )
  return id
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(providerService.getRotatedApiKey).mockReturnValue(key)
  vi.mocked(providerService.getAuthConfig).mockReturnValue(null)
  vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-id', key, isEnabled: true }])
  configure('relay', 'custom-voice', MODEL_CAPABILITY.AUDIO_GENERATION, 'https://speech.example/v1')
})

describe('cloud voice execution', () => {
  it('applies model-specific TTS choices', async () => {
    const id = configure('openai', 'tts-1', MODEL_CAPABILITY.AUDIO_GENERATION, 'https://relay.example#')
    const voices = await listCloudVoices(id)
    expect(voices.map((v) => v.id)).toContain('fable')
    expect(voices.map((v) => v.id)).not.toContain('marin')
    expect(resolveCloudSpeechConfiguration({ modelId: id, voice: 'marin' }).voice).toBe('alloy')
  })

  it('preserves a root relay override through the HTTP request', async () => {
    const id = configure('relay', 'tts-1', MODEL_CAPABILITY.AUDIO_GENERATION, 'https://relay.example#')
    fetchMock.mockResolvedValue(pcmResponse(Uint8Array.of(1, 2)))
    const execution = startCloudSpeech(id, { kind: SpeechInputKind.Text, text: 'Hi' }, speechOptions)
    for await (const chunk of (await execution.output).chunks) expect(chunk.samples).toHaveLength(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://relay.example/audio/speech')
  })

  it('limits persisted speech speed for ElevenLabs at resolution and synthesis', async () => {
    const id = configure('elevenlabs', 'eleven_flash_v2_5', MODEL_CAPABILITY.AUDIO_GENERATION, 'https://eleven.example')
    expect(resolveCloudSpeechConfiguration({ modelId: id, voice: 'id', speed: 2 }).speed).toBe(1.2)
    fetchMock.mockResolvedValue(pcmResponse(Uint8Array.of(1, 2)))
    const execution = startCloudSpeech(id, { kind: SpeechInputKind.Text, text: 'Hi' }, { voice: 'id', speed: 0.5 })
    for await (const chunk of (await execution.output).chunks) expect(chunk.samples).toHaveLength(1)
    expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string).voice_settings.speed).toBe(0.7)
  })

  it('uses the saved audio endpoint and rotated credential, carrying an odd byte and bounding PCM frames', async () => {
    const bytes = new Uint8Array(2 * 5003 + 2)
    const pcm = new DataView(bytes.buffer, 2)
    pcm.setInt16(0, -32768, true)
    pcm.setInt16(2, 16384, true)
    pcm.setInt16(10004, -8192, true)
    fetchMock.mockResolvedValue(pcmResponse(bytes.subarray(2, 3), bytes.subarray(3, 7), bytes.subarray(7)))
    const execution = startCloudSpeech(ttsModel, { kind: SpeechInputKind.Text, text: 'Hello' }, speechOptions)
    const output = await execution.output
    expect(output.format).toEqual({ sampleRate: 24000, channels: 1 })
    const chunks = await Array.fromAsync(output.chunks)
    await execution.completed
    await execution.closed
    expect(chunks.map(({ startFrame, samples }) => [startFrame, samples.length])).toEqual([
      [0, 2],
      [2, 4096],
      [4098, 905]
    ])
    expect(Array.from(chunks[0].samples)).toEqual([-1, 0.5])
    expect(chunks.at(-1)?.samples.at(-1)).toBe(-0.25)
    expect(modelService.getByKey).toHaveBeenCalledWith('relay', 'custom-voice')
    expect(providerService.getRotatedApiKey).toHaveBeenCalledExactlyOnceWith('relay')
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://speech.example/v1/audio/speech')
    expect(new Headers(request?.headers).get('Authorization')).toBe(`Bearer ${key}`)
    expect(JSON.parse(String(request?.body))).toMatchObject({
      model: 'custom-voice',
      input: 'Hello',
      response_format: 'pcm'
    })
    expect(JSON.stringify(output.format)).not.toContain(key)
  })

  it('starts synthesis at the first sentence and keeps frame positions across flush and EOF', async () => {
    const more = Promise.withResolvers<void>()
    const events = (async function* (): AsyncGenerator<SpeechTextEvent> {
      yield { type: 'text', text: 'First sentence. Un' }
      await more.promise
      yield { type: 'text', text: 'finished' }
      yield { type: 'flush' }
      yield { type: 'text', text: '最后一句' }
    })()
    fetchMock.mockImplementation(async () => pcmResponse(Uint8Array.of(0, 32)))
    const execution = startCloudSpeech(ttsModel, { kind: SpeechInputKind.TextStream, events }, speechOptions)
    const chunks = (await execution.output).chunks[Symbol.asyncIterator]()
    await expect(chunks.next()).resolves.toMatchObject({ value: { startFrame: 0, samples: new Float32Array([0.25]) } })
    expect(fetchMock.mock.calls.map(([, request]) => JSON.parse(String(request?.body)).input)).toEqual([
      'First sentence.'
    ])
    more.resolve()
    await expect(chunks.next()).resolves.toMatchObject({ value: { startFrame: 1 } })
    await expect(chunks.next()).resolves.toMatchObject({ value: { startFrame: 2 } })
    await expect(chunks.next()).resolves.toMatchObject({ done: true })
    await execution.completed
    expect(fetchMock.mock.calls.map(([, request]) => JSON.parse(String(request?.body)).input)).toEqual([
      'First sentence.',
      'Unfinished',
      '最后一句'
    ])
  })

  it('does not hand an unmatched trailing byte to the next synthesis request', async () => {
    fetchMock.mockResolvedValue(pcmResponse(Uint8Array.of(20)))
    const execution = startCloudSpeech(ttsModel, { kind: SpeechInputKind.Text, text: 'Hello' }, speechOptions)
    await expect(Array.fromAsync((await execution.output).chunks)).rejects.toMatchObject({ reason: 'invalid_audio' })
    await expect(execution.completed).rejects.toMatchObject({ reason: 'invalid_audio' })
    await execution.closed
  })

  it('aborts an in-flight HTTP request and releases the execution', async () => {
    const started = Promise.withResolvers<AbortSignal>()
    fetchMock.mockImplementation(async (_url, init) => {
      const signal = init!.signal!
      started.resolve(signal)
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const execution = startCloudSpeech(ttsModel, { kind: SpeechInputKind.Text, text: 'Hello' }, speechOptions)
    const chunks = (await execution.output).chunks[Symbol.asyncIterator]()
    const pending = chunks.next()
    const rejected = expect(pending).rejects.toMatchObject({ reason: 'aborted' })
    const requestSignal = await started.promise
    await execution.cancel()
    await rejected
    expect(requestSignal.aborted).toBe(true)
    await expect(execution.completed).rejects.toMatchObject({ reason: 'aborted' })
  })

  it('cancels while waiting for the next text event, without sending a request', async () => {
    const reading = Promise.withResolvers<void>()
    const events = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            reading.resolve()
            return new Promise<IteratorResult<SpeechTextEvent>>(() => undefined)
          }
        }
      }
    }
    const execution = startCloudSpeech(ttsModel, { kind: SpeechInputKind.TextStream, events }, speechOptions)
    const chunks = (await execution.output).chunks[Symbol.asyncIterator]()
    const rejected = expect(chunks.next()).rejects.toMatchObject({ reason: 'aborted' })
    await reading.promise
    await execution.cancel()
    await rejected
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uploads a WebM recording as multipart and exposes the final text and duration only', async () => {
    const modelId = configure('openai', 'whisper-1', MODEL_CAPABILITY.AUDIO_TRANSCRIPT, 'https://stt.example/v1')
    const audio = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3)
    fetchMock.mockResolvedValue(Response.json({ text: ' Test transcript ', language: 'en', duration: 0.7 }))
    const execution = startCloudTranscription(
      modelId,
      { kind: TranscriptionInputKind.Audio, audio, mimeType: 'audio/webm' },
      { language: 'en-US' }
    )
    expect(resolveCloudTranscriptionCapabilities(modelId)).toEqual([{ input: 'audio', output: 'final' }])
    expect(resolveCloudSpeechCapabilities(modelId)).toEqual([])
    await expect(execution.completed).resolves.toEqual({
      text: 'Test transcript',
      language: 'en',
      durationInSeconds: 0.7,
      segments: []
    })
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://stt.example/v1/audio/transcriptions')
    const form = request?.body as FormData
    expect(form.get('model')).toBe('whisper-1')
    expect(form.get('language')).toBe('en')
    const file = form.get('file') as File
    expect(file.name).toBe('speech.webm')
    expect(file.type).toBe('audio/webm')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(audio)
    await execution.closed
  })

  it('maps vendor errors to stable reasons without returning the upstream response body', async () => {
    fetchMock.mockResolvedValue(new Response(`vendor error with ${key}`, { status: 401 }))
    const execution = startCloudSpeech(ttsModel, { kind: SpeechInputKind.Text, text: 'Hello' }, speechOptions)
    const error = await Array.fromAsync((await execution.output).chunks).catch((failure: unknown) => failure)
    expect(error).toMatchObject({ reason: 'unauthorized', message: 'unauthorized' })
    expect(JSON.stringify(error)).not.toContain(key)
    await execution.closed
  })

  it('checks saved availability and credentials without rotating a key or performing a network request', () => {
    expect(getCloudVoiceStatus(ttsModel)).toEqual({ status: 'ready' })
    vi.mocked(providerService.getApiKeys).mockReturnValue([])
    expect(getCloudVoiceStatus(ttsModel)).toEqual({ status: 'failed', reason: 'unauthorized' })
    vi.mocked(modelService.getByKey).mockImplementation(() => {
      throw DataApiErrorFactory.notFound('Model', ttsModel)
    })
    expect(getCloudVoiceStatus(ttsModel)).toEqual({ status: 'failed', reason: 'model_required' })
    expect(providerService.getRotatedApiKey).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('discovers ElevenLabs account voices at the configured versioned host', async () => {
    const modelId = configure(
      'elevenlabs',
      'eleven_flash_v2_5',
      MODEL_CAPABILITY.AUDIO_GENERATION,
      'https://eleven.example/v1/'
    )
    fetchMock.mockResolvedValue(
      Response.json({ voices: [{ voice_id: 'custom-1', name: 'My Voice', labels: { language: 'en' } }] })
    )
    await expect(listCloudVoices(modelId)).resolves.toContainEqual({ id: 'custom-1', name: 'My Voice', language: 'en' })
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://eleven.example/v1/voices')
    expect(new Headers(request?.headers).get('xi-api-key')).toBe(key)
  })

  it.each([
    ['openai', 'gpt-realtime', { id: 'marin', name: 'Marin', language: '' }],
    ['gemini', 'gemini-2.5-flash-native-audio-preview-12-2025', { id: 'Aoede', name: 'Aoede', language: '' }],
    [
      'volcengine-speech',
      'doubao-realtime',
      { id: 'zh_female_vv_jupiter_bigtts', name: 'Vivi (Realtime)', language: 'zh-CN' }
    ]
  ])('lists %s realtime voices without a speech endpoint or API request', async (providerId, apiModelId, voice) => {
    const id = createUniqueModelId(providerId, apiModelId)
    vi.mocked(providerService.getByProviderId).mockReturnValue(makeProvider({ id: providerId }))
    vi.mocked(modelService.getByKey).mockReturnValue(
      makeModel({ id, providerId, apiModelId, capabilities: [MODEL_CAPABILITY.REALTIME] })
    )
    await expect(listCloudVoices(id)).resolves.toContainEqual(voice)
    expect(providerService.getRotatedApiKey).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('streams MiniMax global audio using its regional host and wire model id', async () => {
    const id = configure(
      'minimax-global',
      'speech-2.6-hd',
      MODEL_CAPABILITY.AUDIO_GENERATION,
      'https://api.minimax.io/v1/'
    )
    fetchMock.mockResolvedValue(new Response('data: {"data":{"status":1,"audio":"0040"}}\n\n'))
    const execution = startCloudSpeech(id, { kind: SpeechInputKind.Text, text: 'Hello' }, { voice: 'female-shaonv' })
    await expect(Array.fromAsync((await execution.output).chunks)).resolves.toEqual([
      { startFrame: 0, samples: new Float32Array([0.5]) }
    ])
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.minimax.io/v1/t2a_v2')
    expect(new Headers(request?.headers).get('Authorization')).toBe(`Bearer ${key}`)
    expect(JSON.parse(String(request?.body))).toMatchObject({ model: 'speech-2.6-hd', stream: true })
  })

  it('supports Volcengine new-console X-Api-Key for v3 TTS while still requiring appId when configured or legacy', async () => {
    const id = configure(
      'volcengine-speech',
      'seed-tts-2.0',
      MODEL_CAPABILITY.AUDIO_GENERATION,
      'https://openspeech.example'
    )
    expect(getCloudVoiceStatus(id)).toEqual({ status: 'ready' })
    fetchMock.mockResolvedValue(new Response('{"code":20000000,"data":"AEA="}\n'))
    const v3Execution = startCloudSpeech(id, { kind: SpeechInputKind.Text, text: '你好' }, speechOptions)
    await expect(Array.fromAsync((await v3Execution.output).chunks)).resolves.toEqual([
      { startFrame: 0, samples: new Float32Array([0.5]) }
    ])
    const [v3Url, v3Req] = fetchMock.mock.calls[0]
    expect(v3Url).toBe('https://openspeech.example/api/v3/tts/unidirectional')
    expect(new Headers(v3Req?.headers).get('X-Api-Key')).toBe(key)

    configure('volcengine-speech', 'seed-tts-2.0', MODEL_CAPABILITY.AUDIO_GENERATION, 'https://openspeech.example', {
      'x-api-app-key': 'app-id'
    })
    fetchMock.mockResolvedValue(new Response('{"code":20000000,"data":"AEA="}\n'))
    const execution = startCloudSpeech(id, { kind: SpeechInputKind.Text, text: '你好' }, speechOptions)
    await expect(Array.fromAsync((await execution.output).chunks)).resolves.toEqual([
      { startFrame: 0, samples: new Float32Array([0.5]) }
    ])
    const [url, request] = fetchMock.mock.calls[1]
    const headers = new Headers(request?.headers)
    expect(url).toBe('https://openspeech.example/api/v3/tts/unidirectional')
    expect(headers.get('X-Api-App-Id')).toBe('app-id')
    expect(headers.get('X-Api-Access-Key')).toBe(key)
    expect(headers.get('X-Api-Resource-Id')).toBe('seed-tts-2.0')

    const realtimeId = configure(
      'volcengine-speech',
      'doubao-realtime',
      MODEL_CAPABILITY.REALTIME,
      'https://openspeech.example'
    )
    expect(getCloudVoiceStatus(realtimeId)).toEqual({ status: 'ready' })

    const legacyV1Id = configure(
      'volcengine-speech',
      'seed-tts-1.1',
      MODEL_CAPABILITY.AUDIO_GENERATION,
      'https://openspeech.example'
    )
    expect(getCloudVoiceStatus(legacyV1Id)).toEqual({ status: 'failed', reason: 'invalid_request' })
  })

  it('rejects unsupported vendor capabilities in getCloudVoiceStatus consistently with execution', () => {
    const geminiTts = configure(
      'gemini',
      'gemini-2.5-flash-preview-tts',
      MODEL_CAPABILITY.AUDIO_GENERATION,
      'https://generativelanguage.googleapis.com'
    )
    const elevenStt = configure(
      'elevenlabs',
      'scribe_v2',
      MODEL_CAPABILITY.AUDIO_TRANSCRIPT,
      'https://api.elevenlabs.io/v1'
    )
    expect(getCloudVoiceStatus(geminiTts)).toEqual({ status: 'unsupported', reason: 'unsupported' })
    expect(getCloudVoiceStatus(elevenStt)).toEqual({ status: 'unsupported', reason: 'unsupported' })
  })

  it('allows anonymous local openai-compatible endpoints and resolves path-prefixed /v1 hosts', async () => {
    const localId = configure('custom-local', 'whisper-1', MODEL_CAPABILITY.AUDIO_TRANSCRIPT, 'http://localhost:8000')
    vi.mocked(providerService.getApiKeys).mockReturnValue([])
    vi.mocked(providerService.getRotatedApiKey).mockReturnValue('')
    expect(getCloudVoiceStatus(localId)).toEqual({ status: 'ready' })

    const audio = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3)
    fetchMock.mockResolvedValue(Response.json({ text: 'ok' }))
    const localExec = startCloudTranscription(localId, { kind: TranscriptionInputKind.Audio, audio }, {})
    await expect(localExec.completed).resolves.toMatchObject({ text: 'ok' })
    const [localUrl, localReq] = fetchMock.mock.calls[0]
    expect(localUrl).toBe('http://localhost:8000/v1/audio/transcriptions')
    expect(new Headers(localReq?.headers).has('Authorization')).toBe(false)

    vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-id', key, isEnabled: true }])
    vi.mocked(providerService.getRotatedApiKey).mockReturnValue(key)
    const prefixedId = configure(
      'custom-relay',
      'whisper-1',
      MODEL_CAPABILITY.AUDIO_TRANSCRIPT,
      'https://example.com/openai'
    )
    fetchMock.mockResolvedValue(Response.json({ text: 'prefixed' }))
    const prefixedExec = startCloudTranscription(prefixedId, { kind: TranscriptionInputKind.Audio, audio }, {})
    await expect(prefixedExec.completed).resolves.toMatchObject({ text: 'prefixed' })
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://example.com/openai/v1/audio/transcriptions')
  })

  it('maps transcription request timeouts to timeout instead of aborted', async () => {
    const id = configure('openai', 'whisper-1', MODEL_CAPABILITY.AUDIO_TRANSCRIPT, 'https://stt.example/v1')
    fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError'))
    const execution = startCloudTranscription(
      id,
      { kind: TranscriptionInputKind.Audio, audio: Uint8Array.of(1, 2, 3) },
      {}
    )
    await expect(execution.completed).rejects.toMatchObject({ reason: 'timeout' })
  })

  it('feeds legacy Volcengine batch audio into the same PCM output', async () => {
    const missingApp = configure(
      'volcengine-speech',
      'seed-tts-1.1',
      MODEL_CAPABILITY.AUDIO_GENERATION,
      'https://openspeech.example'
    )
    expect(getCloudVoiceStatus(missingApp)).toEqual({ status: 'failed', reason: 'invalid_request' })

    const id = configure(
      'volcengine-speech',
      'seed-tts-1.1',
      MODEL_CAPABILITY.AUDIO_GENERATION,
      'https://openspeech.example',
      {
        'X-Api-App-Key': 'app-id'
      }
    )
    fetchMock.mockResolvedValue(Response.json({ code: 3000, data: 'AEA=' }))
    const execution = startCloudSpeech(id, { kind: SpeechInputKind.Text, text: '你好' }, { voice: 'legacy' })
    await expect(Array.fromAsync((await execution.output).chunks)).resolves.toEqual([
      { startFrame: 0, samples: new Float32Array([0.5]) }
    ])
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://openspeech.example/api/v1/tts')
    expect(new Headers(request?.headers).get('Authorization')).toBe(`Bearer;${key}`)
    expect(JSON.parse(String(request?.body))).toMatchObject({
      app: { appid: 'app-id' },
      audio: { encoding: 'pcm', voice_type: 'legacy', rate: 24000 },
      request: { model: 'seed-tts-1.1', operation: 'query' }
    })
  })

  it('preserves Volcengine V3 TTS legacy X-Api-App-Id header and filters incompatible Seed voices', async () => {
    const id = configure(
      'volcengine-speech',
      'seed-tts-2.0',
      MODEL_CAPABILITY.AUDIO_GENERATION,
      'https://openspeech.example',
      { 'X-Api-App-Id': 'legacy-app-id' }
    )
    fetchMock.mockResolvedValue(new Response('{"code":20000000,"data":"AEA="}\n'))
    const execution = startCloudSpeech(
      id,
      { kind: SpeechInputKind.Text, text: '你好' },
      { voice: 'zh_female_vv_uranus_bigtts' }
    )
    await expect(Array.fromAsync((await execution.output).chunks)).resolves.toHaveLength(1)
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers)
    expect(headers.get('X-Api-App-Id')).toBe('legacy-app-id')
    expect(headers.get('X-Api-Access-Key')).toBe(key)
    expect(headers.get('X-Api-Key')).toBeNull()

    const voices20 = await listCloudVoices(id)
    expect(voices20.map((v) => v.id)).toContain('zh_female_vv_uranus_bigtts')
    expect(voices20.map((v) => v.id)).not.toContain('zh_female_cancan_mars_bigtts')

    const id11 = configure(
      'volcengine-speech',
      'seed-tts-1.1',
      MODEL_CAPABILITY.AUDIO_GENERATION,
      'https://openspeech.example',
      { 'X-Api-App-Id': 'legacy-app-id' }
    )
    const voices11 = await listCloudVoices(id11)
    expect(voices11.map((v) => v.id)).toContain('zh_female_cancan_mars_bigtts')
    expect(voices11.map((v) => v.id)).not.toContain('zh_female_vv_uranus_bigtts')
  })

  it('rejects non-loopback HTTP endpoints in status checks and exposes speech streaming capabilities', () => {
    const insecure = configure(
      'custom-remote',
      'whisper-1',
      MODEL_CAPABILITY.AUDIO_TRANSCRIPT,
      'http://remote.example.com/v1'
    )
    expect(getCloudVoiceStatus(insecure)).toEqual({ status: 'failed', reason: 'invalid_request' })

    const speechId = configure(
      'openai',
      'gpt-4o-mini-tts',
      MODEL_CAPABILITY.AUDIO_GENERATION,
      'https://api.openai.com/v1'
    )
    expect(resolveCloudSpeechConfiguration({ modelId: speechId, language: 'en-US' })).toMatchObject({
      status: { status: 'ready' },
      capabilities: {
        speech: expect.arrayContaining([{ input: SpeechInputKind.TextStream, output: SpeechOutputKind.PcmStream }])
      }
    })
  })
})
