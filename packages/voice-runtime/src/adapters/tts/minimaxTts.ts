import { getVoiceVendor } from '../../catalog/vendors'
import type { AudioChunk, PcmSampleRate } from '../../contracts/audio'
import { VoiceRuntimeError } from '../../contracts/errors'
import type { TtsStreamAdapter, TtsSynthesizeOptions, VoiceTransportDeps } from '../../contracts/sessions'
import type { VoiceCredential } from '../../contracts/vendors'
import { decodeHex } from '../../internal/base64'
import {
  buildHeaders,
  normalizeBaseUrl,
  parseSseDataStream,
  requestStreamResponse,
  requireApiKey,
  stripV1Suffix
} from '../../internal/http'

interface MiniMaxTtsChunkPayload {
  readonly base_resp?: { readonly status_code?: number; readonly status_msg?: string }
  readonly data?: { readonly audio?: string; readonly status?: number }
}

export function createMiniMaxTtsAdapter(credential: VoiceCredential, deps?: VoiceTransportDeps): TtsStreamAdapter {
  const vendor = getVoiceVendor('minimax')
  const fallbackBase = (credential.region && vendor.regionalBaseUrls?.[credential.region]) ?? vendor.defaultBaseUrl
  const baseUrl = stripV1Suffix(normalizeBaseUrl(credential.baseUrl, fallbackBase, 'minimax'))

  return {
    async *synthesizeStream(options: TtsSynthesizeOptions): AsyncIterable<AudioChunk> {
      const text = options.text.trim()
      if (!text) return
      const apiKey = requireApiKey(credential, 'minimax')
      const encoding = options.format ?? 'pcm16'
      const sampleRate: PcmSampleRate = options.sampleRate ?? 24000
      const format = encoding === 'pcm16' ? 'pcm' : encoding

      const headers = buildHeaders(
        {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        credential.headers
      )

      const response = await requestStreamResponse(
        {
          url: `${baseUrl}/v1/t2a_v2`,
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: options.model ?? 'speech-2.8-hd',
            text,
            stream: true,
            stream_options: { exclude_aggregated_audio: true },
            voice_setting: {
              voice_id: options.voiceId,
              ...(options.speed !== undefined ? { speed: options.speed } : {})
            },
            audio_setting: {
              format,
              sample_rate: sampleRate,
              channel: 1
            }
          }),
          vendorId: 'minimax',
          signal: options.signal
        },
        deps?.fetch
      )

      let emittedAudio = false
      for await (const dataLine of parseSseDataStream(response, options.signal)) {
        let payload: MiniMaxTtsChunkPayload
        try {
          payload = JSON.parse(dataLine) as MiniMaxTtsChunkPayload
        } catch (cause) {
          throw new VoiceRuntimeError('protocol', 'MiniMax TTS returned invalid SSE JSON.', {
            vendorId: 'minimax',
            cause
          })
        }
        if (payload.base_resp?.status_code && payload.base_resp.status_code !== 0) {
          throw new VoiceRuntimeError(
            payload.base_resp.status_code === 1004 ? 'unauthorized' : 'protocol',
            payload.base_resp.status_msg || `MiniMax TTS error ${payload.base_resp.status_code}`,
            { vendorId: 'minimax' }
          )
        }
        const hexAudio = payload.data?.audio
        if (!hexAudio) continue
        // status === 2 signals the final summary packet which repeats full audio in multi-chunk streams,
        // or carries the sole audio chunk for very short single-frame responses.
        if (payload.data?.status === 2 && emittedAudio) continue
        const bytes = decodeHex(hexAudio)
        if (bytes.byteLength === 0) continue
        emittedAudio = true
        yield encoding === 'pcm16'
          ? {
              data: bytes,
              encoding: 'pcm16',
              sampleRate,
              pcmFormat: { sampleRate, channels: 1, bitDepth: 16 }
            }
          : { data: bytes, encoding, sampleRate }
      }
    }
  }
}
