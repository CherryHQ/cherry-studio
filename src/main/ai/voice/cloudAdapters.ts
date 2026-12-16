import {
  createElevenLabsTtsAdapter,
  createMiniMaxTtsAdapter,
  createOpenAiSttBatchAdapter,
  createOpenAiTtsAdapter,
  createVolcengineTtsAdapter,
  normalizeVoiceBaseUrl
} from '@cherrystudio/voice-runtime/adapters'
import { getVoiceVendor, clampSpeechSpeed, supportsSpeechVoice } from '@cherrystudio/voice-runtime/catalog'
import {
  isAbortError,
  VoiceRuntimeError as AdapterError,
  type VoiceCredential,
  type VoiceVendorId
} from '@cherrystudio/voice-runtime/contracts'
import { discoverVoiceVoices } from '@cherrystudio/voice-runtime/discovery'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { DEFAULT_SPEECH_SPEED } from '@shared/ai/localVoice'
import {
  isCloudVoiceModelId,
  resolveCloudVoiceVendor,
  SpeechInputKind,
  SpeechOutputKind,
  supportsCloudRealtime,
  supportsCloudSpeech,
  supportsCloudTranscription,
  TranscriptionInputKind,
  TranscriptionOutputKind,
  type SpeechPcmChunk,
  type SpeechTextEvent
} from '@shared/ai/voice'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { ENDPOINT_TYPE, parseUniqueModelId, type EndpointType, type Model } from '@shared/data/types/model'
import type { InputFor, OutputFor } from '@shared/ipc/types'
import { formatApiHost, withoutTrailingSlash } from '@shared/utils/api'
import { isRealtimeModel } from '@shared/utils/model'

import { customFetch } from '../utils/customFetch'
import { getBaseUrl, getExtraHeaders } from '../utils/provider'
import type { SpeechExecution, SpeechRequest, TranscriptionExecution, TranscriptionRequest } from './executionTypes'
import { checkAbort, VoiceRuntimeError } from './VoiceRuntimeError'

export { isCloudVoiceModelId } from '@shared/ai/voice'

const SAMPLE_RATE = 24000
const MAX_PCM_FRAMES = 4096
const MAX_TEXT_CHARS = 1024
const speechCapabilities = [
  { input: SpeechInputKind.Text, output: SpeechOutputKind.PcmStream },
  { input: SpeechInputKind.TextStream, output: SpeechOutputKind.PcmStream }
]
const transcriptionCapabilities = [{ input: TranscriptionInputKind.Audio, output: TranscriptionOutputKind.Final }]
const transport: { fetch: typeof customFetch } = {
  // Provider-specific credential headers must stay on the configured host.
  fetch: (input, init) => customFetch(input, { ...init, redirect: 'error' })
}

export function resolveCloudModel(id: string) {
  if (!isCloudVoiceModelId(id)) throw new VoiceRuntimeError('unsupported')
  const { providerId, modelId } = parseUniqueModelId(id)
  try {
    const model = modelService.getByKey(providerId, modelId)
    const provider = providerService.getByProviderId(providerId)
    if (!model.isEnabled || !provider.isEnabled) throw new VoiceRuntimeError('unsupported')
    return { model, provider, vendorId: resolveCloudVoiceVendor(provider), apiModelId: model.apiModelId ?? modelId }
  } catch (error) {
    if (isDataApiNotFoundError(error)) throw new VoiceRuntimeError('model_required')
    throw error
  }
}

type CloudModel = ReturnType<typeof resolveCloudModel>

const CLOUD_TRANSCRIPTION_TIMEOUT_MS = 120_000

function isOpenAiAudio(vendorId: VoiceVendorId): vendorId is 'openai' | 'openai-compatible' {
  return vendorId === 'openai' || vendorId === 'openai-compatible'
}

function isTimeoutError(value: unknown): boolean {
  return value instanceof DOMException && value.name === 'TimeoutError'
}

function allowsAnonymousOpenAiCompatible(provider: CloudModel['provider'], baseUrl: string): boolean {
  const authConfig = providerService.getAuthConfig(provider.id)
  if (authConfig?.type === 'api-key' && authConfig.required === false) return true
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase()
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
  } catch {
    return false
  }
}

export function mapCloudError(error: unknown, signal?: AbortSignal): VoiceRuntimeError {
  if (
    isTimeoutError(signal?.reason) ||
    isTimeoutError(error) ||
    (error instanceof Error && isTimeoutError(error.cause))
  )
    return new VoiceRuntimeError('timeout')
  if (signal?.aborted && signal.reason instanceof VoiceRuntimeError) return signal.reason
  if (signal?.aborted || isAbortError(error)) return new VoiceRuntimeError('aborted')
  if (error instanceof VoiceRuntimeError) return error
  if (error instanceof AdapterError) {
    switch (error.code) {
      case 'unauthorized':
      case 'timeout':
      case 'unsupported':
        return new VoiceRuntimeError(error.code)
      case 'invalid-config':
        return new VoiceRuntimeError('invalid_request')
      case 'invalid-voice':
        return new VoiceRuntimeError('voice_unavailable')
    }
  }
  return new VoiceRuntimeError('operation_failed')
}

function assertAllowedVoiceBaseUrl(baseUrl: string): void {
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    throw new VoiceRuntimeError('invalid_request')
  }
  if (parsed.username || parsed.password || baseUrl.includes('?') || baseUrl.includes('#')) {
    throw new VoiceRuntimeError('invalid_request')
  }
  const hostname = parsed.hostname.toLowerCase()
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new VoiceRuntimeError('invalid_request')
  }
}

function resolveConnection({ provider, vendorId, apiModelId, model }: CloudModel, endpoint?: EndpointType) {
  let baseUrl = withoutTrailingSlash(getBaseUrl(provider, endpoint).trim())
  if (!baseUrl) throw new VoiceRuntimeError('invalid_request')
  if (vendorId === 'openai' && isRealtimeModel(model)) {
    baseUrl = normalizeVoiceBaseUrl(baseUrl, getVoiceVendor(vendorId).defaultBaseUrl, vendorId)
  }
  if (isOpenAiAudio(vendorId)) baseUrl = formatApiHost(baseUrl)
  if (!baseUrl) throw new VoiceRuntimeError('invalid_request')
  if (vendorId === 'minimax' || vendorId === 'elevenlabs') baseUrl = baseUrl.replace(/\/v1$/, '')
  assertAllowedVoiceBaseUrl(baseUrl)
  const headers = new Headers(getExtraHeaders(provider))
  if (vendorId !== 'volcengine') return { baseUrl, headers }

  const appId = (headers.get('X-Api-App-Id') ?? headers.get('X-Api-App-Key'))?.trim() || undefined
  if (!appId && apiModelId === 'seed-tts-1.1') {
    throw new VoiceRuntimeError('invalid_request')
  }
  const resourceId =
    headers.get('X-Api-Resource-Id')?.trim() ||
    (apiModelId === 'seed-tts-2.0' || apiModelId === 'doubao-tts-bigmodel' ? 'seed-tts-2.0' : undefined)
  for (const name of ['X-Api-App-Key', 'X-Api-App-Id', 'X-Api-Access-Key', 'X-Api-Key', 'X-Api-Resource-Id']) {
    headers.delete(name)
  }
  return { baseUrl, ...(appId ? { appId } : {}), resourceId, headers }
}

export function resolveCredential(target: CloudModel, endpoint?: EndpointType): VoiceCredential {
  const { headers, ...connection } = resolveConnection(target, endpoint)
  const apiKey = providerService.getRotatedApiKey(target.provider.id).trim()
  const allowAnonymous =
    target.vendorId === 'openai-compatible' && allowsAnonymousOpenAiCompatible(target.provider, connection.baseUrl)
  if (!apiKey && !allowAnonymous) throw new VoiceRuntimeError('unauthorized')
  headers.delete(target.vendorId === 'elevenlabs' ? 'xi-api-key' : 'Authorization')
  return { ...connection, ...(apiKey ? { apiKey } : {}), headers: Object.fromEntries(headers) }
}

function statusFor(target: CloudModel, endpoint?: EndpointType) {
  const connection = resolveConnection(target, endpoint)
  const allowAnonymous =
    target.vendorId === 'openai-compatible' && allowsAnonymousOpenAiCompatible(target.provider, connection.baseUrl)
  if (
    !allowAnonymous &&
    !providerService.getApiKeys(target.provider.id, { enabled: true }).some(({ key }) => key.trim())
  )
    throw new VoiceRuntimeError('unauthorized')
  return { status: 'ready' as const }
}

function failedStatus(error: unknown): OutputFor<'ai.voice.model.status'> {
  const { reason } = mapCloudError(error)
  return { status: reason === 'unsupported' ? 'unsupported' : 'failed', reason }
}

export function getCloudVoiceStatus(modelId: string): OutputFor<'ai.voice.model.status'> {
  try {
    const target = resolveCloudModel(modelId)
    if (supportsCloudSpeech(target.model, target.vendorId))
      return statusFor(target, ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH)
    if (supportsCloudTranscription(target.model, target.vendorId))
      return statusFor(target, ENDPOINT_TYPE.OPENAI_AUDIO_TRANSCRIPTION)
    if (supportsCloudRealtime(target.model, target.vendorId)) return statusFor(target)
    throw new VoiceRuntimeError('unsupported')
  } catch (error) {
    return failedStatus(error)
  }
}

export function resolveCloudSpeechCapabilities(modelId: string) {
  const { model, vendorId } = resolveCloudModel(modelId)
  return supportsCloudSpeech(model, vendorId) ? speechCapabilities : []
}

export function resolveCloudTranscriptionCapabilities(modelId: string) {
  const { model, vendorId } = resolveCloudModel(modelId)
  return supportsCloudTranscription(model, vendorId) ? transcriptionCapabilities : []
}

export function resolveCloudSpeechConfiguration(
  input: InputFor<'ai.voice.speech.resolve'> & { modelId: Model['id'] }
): OutputFor<'ai.voice.speech.resolve'> {
  const selection = { ...input, speed: input.speed ?? DEFAULT_SPEECH_SPEED }
  try {
    const target = resolveCloudModel(input.modelId)
    if (!supportsCloudSpeech(target.model, target.vendorId)) throw new VoiceRuntimeError('unsupported')
    const vendor = getVoiceVendor(target.vendorId)
    const voice =
      (input.voice && supportsSpeechVoice(target.vendorId, target.apiModelId, input.voice) ? input.voice : undefined) ??
      vendor.builtinModels.find(({ id }) => id === target.apiModelId)?.defaultVoiceId ??
      (target.vendorId === 'openai'
        ? 'alloy'
        : vendor.builtinVoices.find(
            ({ id, capabilities }) =>
              supportsSpeechVoice(target.vendorId, target.apiModelId, id) &&
              (!capabilities?.length || capabilities.some((c) => c === 'tts-stream' || c === 'tts-batch'))
          )?.id)
    return {
      ...selection,
      speed: clampSpeechSpeed(selection.speed, target.vendorId),
      voice,
      capabilities: { speech: speechCapabilities },
      status: statusFor(target, ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH)
    }
  } catch (error) {
    return { ...selection, status: failedStatus(error) }
  }
}

export function resolveCloudTranscriptionConfiguration(
  input: InputFor<'ai.voice.transcription.resolve'> & { modelId: Model['id'] }
): OutputFor<'ai.voice.transcription.resolve'> {
  try {
    const target = resolveCloudModel(input.modelId)
    if (!supportsCloudTranscription(target.model, target.vendorId)) throw new VoiceRuntimeError('unsupported')
    return {
      ...input,
      capabilities: { transcription: transcriptionCapabilities },
      status: statusFor(target, ENDPOINT_TYPE.OPENAI_AUDIO_TRANSCRIPTION)
    }
  } catch (error) {
    return { ...input, status: failedStatus(error) }
  }
}

export function getCloudVoiceLookupScope(modelId: string): 'realtime' | 'speech' {
  try {
    return isRealtimeModel(resolveCloudModel(modelId).model) ? 'realtime' : 'speech'
  } catch {
    return 'speech'
  }
}

export async function listCloudVoices(
  modelId: string,
  signal?: AbortSignal
): Promise<OutputFor<'ai.speech.voices.list'>> {
  try {
    checkAbort(signal)
    const target = resolveCloudModel(modelId)
    const realtime = isRealtimeModel(target.model)
    if (realtime) {
      if (!supportsCloudRealtime(target.model, target.vendorId)) throw new VoiceRuntimeError('unsupported')
    } else if (!supportsCloudSpeech(target.model, target.vendorId)) {
      throw new VoiceRuntimeError('unsupported')
    }
    const credential = !getVoiceVendor(target.vendorId).supportsVoiceDiscovery
      ? {}
      : resolveCredential(target, realtime ? undefined : ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH)
    const voices = await discoverVoiceVoices(
      {
        vendorId: target.vendorId,
        credential,
        signal
      },
      transport
    )
    checkAbort(signal)
    return voices
      .filter(({ id }) => realtime || supportsSpeechVoice(target.vendorId, target.apiModelId, id))
      .filter(({ capabilities }) =>
        !capabilities?.length
          ? true
          : realtime
            ? capabilities.includes('realtime-s2s')
            : capabilities.some((c) => c === 'tts-stream' || c === 'tts-batch')
      )
      .map(({ id, name, language }) => ({ id, name, language: language ?? '' }))
  } catch (error) {
    throw mapCloudError(error, signal)
  }
}

function createSpeechAdapter(vendorId: VoiceVendorId, credential: VoiceCredential) {
  if (isOpenAiAudio(vendorId)) return createOpenAiTtsAdapter(credential, transport, vendorId)
  switch (vendorId) {
    case 'minimax':
      return createMiniMaxTtsAdapter(credential, transport)
    case 'elevenlabs':
      return createElevenLabsTtsAdapter(credential, transport)
    case 'volcengine':
      return createVolcengineTtsAdapter(credential, transport)
    default:
      throw new VoiceRuntimeError('unsupported')
  }
}

async function nextTextEvent(iterator: AsyncIterator<SpeechTextEvent>, signal: AbortSignal) {
  checkAbort(signal)
  const abort = Promise.withResolvers<never>()
  const reject = () => abort.reject(signal.reason)
  signal.addEventListener('abort', reject, { once: true })
  try {
    return await Promise.race([iterator.next(), abort.promise])
  } finally {
    signal.removeEventListener('abort', reject)
  }
}

function* splitSpeechText(text: string, flush: boolean, maxChars: number): Generator<string, string> {
  const sentenceEnd = /[。！？]+|[.!?]+(?=\s|$)|\n+/g
  let consumed = 0
  function* splitUntil(end: number, includeTail: boolean) {
    while (end - consumed > maxChars) {
      const limit = consumed + maxChars
      const boundary = text.lastIndexOf(' ', limit)
      const split = boundary > consumed ? boundary : limit - Number(/[\uD800-\uDBFF]/.test(text[limit - 1]))
      yield text.slice(consumed, split)
      consumed = split
    }
    if (includeTail) {
      yield text.slice(consumed, end)
      consumed = end
    }
  }
  for (const match of text.matchAll(sentenceEnd)) {
    yield* splitUntil(match.index + match[0].length, true)
  }
  yield* splitUntil(text.length, flush)
  return text.slice(consumed)
}

async function* speechSegments(input: SpeechRequest['input'], maxChars: number, signal: AbortSignal) {
  if (input.kind === SpeechInputKind.Text) {
    if (input.text.length <= maxChars) yield input.text
    else yield* splitSpeechText(input.text, true, maxChars)
    return
  }

  const iterator = input.events[Symbol.asyncIterator]()
  let tail = ''
  try {
    while (true) {
      const item = await nextTextEvent(iterator, signal)
      if (item.done) break
      if (item.value.type === 'text') tail += item.value.text
      tail = yield* splitSpeechText(tail, item.value.type === 'flush', maxChars)
    }
    yield tail
  } finally {
    // An upstream iterator may still be waiting for input after cancellation.
    void Promise.resolve(iterator.return?.()).catch(() => undefined)
  }
}

export function startCloudSpeech(
  modelId: string,
  input: SpeechRequest['input'],
  options: SpeechRequest['options'],
  signal?: AbortSignal
): SpeechExecution<typeof SpeechOutputKind.PcmStream> {
  let target: CloudModel
  let adapter: ReturnType<typeof createSpeechAdapter>
  try {
    checkAbort(signal)
    target = resolveCloudModel(modelId)
    if (!supportsCloudSpeech(target.model, target.vendorId)) throw new VoiceRuntimeError('unsupported')
    adapter = createSpeechAdapter(target.vendorId, resolveCredential(target, ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH))
  } catch (error) {
    throw mapCloudError(error, signal)
  }
  const controller = new AbortController()
  const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const completion = Promise.withResolvers<void>()
  const closed = completion.promise.then(
    () => undefined,
    () => undefined
  )
  const format = { sampleRate: SAMPLE_RATE, channels: 1 }

  async function* synthesize(): AsyncGenerator<SpeechPcmChunk> {
    try {
      checkAbort(lifetime)
      let startFrame = 0
      // The legacy Volcengine endpoint limits each request to 1024 UTF-8 bytes.
      const maxChars = target.vendorId === 'volcengine' && target.apiModelId === 'seed-tts-1.1' ? 256 : MAX_TEXT_CHARS
      for await (const segment of speechSegments(input, maxChars, lifetime)) {
        checkAbort(lifetime)
        const text = segment.trim()
        if (!text) continue
        let carry: number | undefined
        for await (const chunk of adapter.synthesizeStream({
          model: target.apiModelId,
          voiceId: options.voice,
          speed: options.speed,
          text,
          format: 'pcm16',
          sampleRate: SAMPLE_RATE,
          signal: lifetime
        })) {
          checkAbort(lifetime)
          const bytes = chunk.data
          let offset = 0
          while (bytes.length - offset + Number(carry !== undefined) >= 2) {
            const frames = Math.min(
              MAX_PCM_FRAMES,
              Math.floor((bytes.length - offset + Number(carry !== undefined)) / 2)
            )
            const samples = new Float32Array(frames)
            for (let frame = 0; frame < frames; frame++) {
              const low = carry ?? bytes[offset++]
              carry = undefined
              const signed = (bytes[offset++] << 24) >> 16
              samples[frame] = (signed | low) / 32768
            }
            yield { startFrame, samples }
            startFrame += frames
            checkAbort(lifetime)
          }
          if (offset < bytes.length) carry = bytes[offset]
        }
        checkAbort(lifetime)
        if (carry !== undefined) throw new VoiceRuntimeError('invalid_audio')
      }
      if (!startFrame) throw new VoiceRuntimeError('invalid_audio')
      completion.resolve()
    } catch (error) {
      const failure = mapCloudError(error, lifetime)
      completion.reject(failure)
      throw failure
    } finally {
      completion.reject(new VoiceRuntimeError('aborted'))
    }
  }

  const chunks = synthesize()
  const close = () => {
    void chunks.return(undefined).then(
      () => completion.reject(mapCloudError(undefined, lifetime)),
      (error: unknown) => completion.reject(mapCloudError(error, lifetime))
    )
  }
  lifetime.addEventListener('abort', close, { once: true })
  void closed.then(() => lifetime.removeEventListener('abort', close))
  return {
    output: Promise.resolve({ kind: SpeechOutputKind.PcmStream, format, chunks }),
    completed: completion.promise,
    closed,
    cancel: () => {
      controller.abort(new VoiceRuntimeError('aborted'))
      return closed
    }
  }
}

export function startCloudTranscription(
  modelId: string,
  input: Extract<TranscriptionRequest['input'], { kind: typeof TranscriptionInputKind.Audio }>,
  options: TranscriptionRequest['options'],
  signal?: AbortSignal
): TranscriptionExecution {
  const controller = new AbortController()
  const timeout = AbortSignal.timeout(CLOUD_TRANSCRIPTION_TIMEOUT_MS)
  const lifetime = signal
    ? AbortSignal.any([signal, controller.signal, timeout])
    : AbortSignal.any([controller.signal, timeout])
  const completed = (async () => {
    try {
      checkAbort(lifetime)
      const target = resolveCloudModel(modelId)
      if (!supportsCloudTranscription(target.model, target.vendorId)) throw new VoiceRuntimeError('unsupported')
      const credential = resolveCredential(target, ENDPOINT_TYPE.OPENAI_AUDIO_TRANSCRIPTION)
      const adapter = createOpenAiSttBatchAdapter(
        credential,
        transport,
        target.vendorId === 'openai' ? 'openai' : 'openai-compatible'
      )
      const mimeType = input.mimeType ?? 'audio/wav'
      const result = await adapter.transcribe({
        audio: input.audio,
        mimeType,
        filename: mimeType === 'audio/webm' ? 'speech.webm' : 'speech.wav',
        model: target.apiModelId,
        language: options.language?.split('-')[0].toLowerCase(),
        signal: lifetime
      })
      checkAbort(lifetime)
      if (!result.text) throw new VoiceRuntimeError('no_speech')
      return { text: result.text, segments: [], language: result.language, durationInSeconds: result.durationSeconds }
    } catch (error) {
      throw mapCloudError(error, lifetime)
    }
  })()
  const closed = completed.then(
    () => undefined,
    () => undefined
  )
  return {
    completed,
    closed,
    updates: {
      async *[Symbol.asyncIterator]() {
        const { text } = await completed
        yield { revision: 1, text, provisionalStart: text.length, final: true }
      }
    },
    cancel: () => {
      controller.abort(new VoiceRuntimeError('aborted'))
      return closed
    }
  }
}
