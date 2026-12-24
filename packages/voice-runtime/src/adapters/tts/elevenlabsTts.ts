import { clampSpeechSpeed, getVoiceVendor } from '../../catalog/vendors'
import type { AudioChunk, PcmSampleRate } from '../../contracts/audio'
import { VoiceRuntimeError } from '../../contracts/errors'
import type { TtsStreamAdapter, TtsSynthesizeOptions, VoiceTransportDeps } from '../../contracts/sessions'
import type { VoiceCredential } from '../../contracts/vendors'
import {
  buildHeaders,
  normalizeBaseUrl,
  requestStreamResponse,
  requireApiKey,
  stripV1Suffix
} from '../../internal/http'
import { streamResponseAudioChunks } from './openaiTts'

export function createElevenLabsTtsAdapter(credential: VoiceCredential, deps?: VoiceTransportDeps): TtsStreamAdapter {
  const vendor = getVoiceVendor('elevenlabs')
  const baseUrl = stripV1Suffix(normalizeBaseUrl(credential.baseUrl, vendor.defaultBaseUrl, 'elevenlabs'))

  return {
    async *synthesizeStream(options: TtsSynthesizeOptions): AsyncIterable<AudioChunk> {
      const text = options.text.trim()
      if (!text) return
      const apiKey = requireApiKey(credential, 'elevenlabs')
      const voiceId = options.voiceId.trim()
      if (!voiceId) {
        throw new VoiceRuntimeError('invalid-voice', 'ElevenLabs voiceId is required.', {
          vendorId: 'elevenlabs'
        })
      }

      const encoding = options.format ?? 'pcm16'
      const sampleRate: PcmSampleRate = options.sampleRate ?? 24000
      const outputFormat = encoding === 'pcm16' ? `pcm_${sampleRate}` : 'mp3_44100_128'
      const headers = buildHeaders(
        {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json'
        },
        credential.headers
      )

      const response = await requestStreamResponse(
        {
          url: `${baseUrl}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=${encodeURIComponent(outputFormat)}`,
          method: 'POST',
          headers,
          body: JSON.stringify({
            text,
            model_id: options.model ?? 'eleven_flash_v2_5',
            ...(options.speed !== undefined
              ? { voice_settings: { speed: clampSpeechSpeed(options.speed, 'elevenlabs') } }
              : {})
          }),
          vendorId: 'elevenlabs',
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
          : { encoding: 'mp3', sampleRate: 44100 },
        options.signal
      )
    }
  }
}
