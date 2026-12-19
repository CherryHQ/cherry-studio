import { getVoiceVendor, supportsSpeechVoice } from '../../catalog/vendors'
import type { AudioChunk, PcmSampleRate } from '../../contracts/audio'
import { VoiceRuntimeError } from '../../contracts/errors'
import type { TtsStreamAdapter, TtsSynthesizeOptions, VoiceTransportDeps } from '../../contracts/sessions'
import type { VoiceCredential, VoiceVendorId } from '../../contracts/vendors'
import { buildHeaders, requestStreamResponse, normalizeBaseUrl } from '../../internal/http'

export async function* streamResponseAudioChunks(
  response: Response,
  chunkMeta: Omit<AudioChunk, 'data'>,
  signal?: AbortSignal
): AsyncIterable<AudioChunk> {
  if (!response.body) {
    const buffer = await response.arrayBuffer()
    if (signal?.aborted) return
    if (buffer.byteLength > 0) {
      yield { ...chunkMeta, data: new Uint8Array(buffer) }
    }
    return
  }

  const reader = response.body.getReader()
  try {
    while (true) {
      if (signal?.aborted) break
      const { value, done } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        yield { ...chunkMeta, data: value }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export function createOpenAiTtsAdapter(
  credential: VoiceCredential,
  deps?: VoiceTransportDeps,
  vendorId: Extract<VoiceVendorId, 'openai' | 'openai-compatible'> = 'openai'
): TtsStreamAdapter {
  const vendor = getVoiceVendor(vendorId)
  const baseUrl = normalizeBaseUrl(credential.baseUrl, vendor.defaultBaseUrl, vendorId)

  return {
    async *synthesizeStream(options: TtsSynthesizeOptions): AsyncIterable<AudioChunk> {
      const text = options.text.trim()
      if (!text) return
      const encoding = options.format ?? 'pcm16'
      // Native OpenAI `/audio/speech` PCM output is fixed at 24 kHz mono s16le.
      const sampleRate: PcmSampleRate =
        vendorId === 'openai' && encoding === 'pcm16' ? 24000 : (options.sampleRate ?? 24000)
      const responseFormat = encoding === 'pcm16' ? 'pcm' : encoding
      const apiKey = credential.apiKey?.trim()
      if (vendorId === 'openai' && !apiKey) {
        throw new VoiceRuntimeError('invalid-config', 'Missing API key for openai.', {
          vendorId
        })
      }

      const headers = buildHeaders(
        {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        },
        credential.headers
      )

      const response = await requestStreamResponse(
        {
          url: `${baseUrl}/audio/speech`,
          method: 'POST',
          headers,
          body: JSON.stringify({
            model:
              options.model ??
              vendor.builtinModels.find((m) => m.capabilities.includes('tts-stream'))?.id ??
              'gpt-4o-mini-tts',
            input: text,
            voice: supportsSpeechVoice(vendorId, options.model ?? '', options.voiceId) ? options.voiceId : 'alloy',
            response_format: responseFormat,
            ...(options.speed !== undefined ? { speed: options.speed } : {})
          }),
          vendorId,
          signal: options.signal
        },
        deps?.fetch
      )

      yield* streamResponseAudioChunks(
        response,
        encoding === 'pcm16'
          ? {
              encoding: 'pcm16',
              sampleRate,
              pcmFormat: { sampleRate, channels: 1, bitDepth: 16 }
            }
          : { encoding, sampleRate },
        options.signal
      )
    }
  }
}
