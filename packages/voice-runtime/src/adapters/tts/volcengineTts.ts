import { getVoiceVendor } from '../../catalog/vendors'
import type { AudioChunk, PcmSampleRate } from '../../contracts/audio'
import { VoiceRuntimeError } from '../../contracts/errors'
import type { TtsStreamAdapter, TtsSynthesizeOptions, VoiceTransportDeps } from '../../contracts/sessions'
import type { VoiceCredential } from '../../contracts/vendors'
import { decodeBase64 } from '../../internal/base64'
import { buildHeaders, normalizeBaseUrl, parseNdjsonStream, requestStreamResponse } from '../../internal/http'

interface VolcengineTtsStreamChunk {
  readonly code?: number
  readonly message?: string
  readonly data?: string | null
}

export function createVolcengineTtsAdapter(credential: VoiceCredential, deps?: VoiceTransportDeps): TtsStreamAdapter {
  const vendor = getVoiceVendor('volcengine')
  const baseUrl = normalizeBaseUrl(credential.baseUrl, vendor.defaultBaseUrl, 'volcengine')

  return {
    async *synthesizeStream(options: TtsSynthesizeOptions): AsyncIterable<AudioChunk> {
      const text = options.text.trim()
      if (!text) return

      const appId = credential.appId?.trim()
      const accessToken = credential.accessToken?.trim() || credential.apiKey?.trim()
      if (!accessToken) {
        throw new VoiceRuntimeError('invalid-config', 'Volcengine TTS requires apiKey or appId and accessToken.', {
          vendorId: 'volcengine'
        })
      }

      const encoding = options.format ?? 'pcm16'
      const sampleRate: PcmSampleRate = options.sampleRate ?? 24000
      const resourceId = credential.resourceId?.trim() || 'volc.service_type.10029'

      const authHeaders: Record<string, string> = appId
        ? {
            'X-Api-App-Id': appId,
            'X-Api-Access-Key': accessToken
          }
        : {
            'X-Api-Key': accessToken
          }

      const headers = buildHeaders(
        {
          'Content-Type': 'application/json',
          ...authHeaders,
          'X-Api-Resource-Id': resourceId
        },
        credential.headers
      )

      const response = await requestStreamResponse(
        {
          url: `${baseUrl}/api/v3/tts/unidirectional`,
          method: 'POST',
          headers,
          body: JSON.stringify({
            user: { uid: 'cherry-mobile' },
            req_params: {
              text,
              speaker: options.voiceId,
              audio_params: {
                format: encoding === 'pcm16' ? 'pcm' : encoding,
                sample_rate: sampleRate,
                ...(options.speed !== undefined ? { speech_rate: Math.round((options.speed - 1) * 50) } : {})
              }
            }
          }),
          vendorId: 'volcengine',
          signal: options.signal
        },
        deps?.fetch
      )

      for await (const rawLine of parseNdjsonStream(response, options.signal)) {
        const line = rawLine.startsWith('data:') ? rawLine.slice(5).trim() : rawLine
        if (!line || line === '[DONE]') continue
        let payload: VolcengineTtsStreamChunk
        try {
          payload = JSON.parse(line) as VolcengineTtsStreamChunk
        } catch (cause) {
          throw new VoiceRuntimeError('protocol', 'Volcengine TTS returned invalid JSON chunk.', {
            vendorId: 'volcengine',
            cause
          })
        }
        if (payload.code && payload.code !== 0 && payload.code !== 20000000) {
          throw new VoiceRuntimeError(
            payload.code === 45000001 || payload.code === 401 ? 'unauthorized' : 'protocol',
            payload.message || `Volcengine TTS error ${payload.code}`,
            { vendorId: 'volcengine' }
          )
        }
        if (!payload.data) continue
        const bytes = decodeBase64(payload.data)
        if (bytes.byteLength === 0) continue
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
