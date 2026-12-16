import { getVoiceVendor, supportsSpeechVoice } from '../../catalog/vendors'
import type { AudioChunk, PcmSampleRate } from '../../contracts/audio'
import { VoiceRuntimeError } from '../../contracts/errors'
import type { TtsStreamAdapter, TtsSynthesizeOptions, VoiceTransportDeps } from '../../contracts/sessions'
import type { VoiceCredential } from '../../contracts/vendors'
import { decodeBase64 } from '../../internal/base64'
import {
  buildHeaders,
  normalizeBaseUrl,
  parseNdjsonStream,
  requestJson,
  requestStreamResponse
} from '../../internal/http'
import { createUuid } from '../../internal/uuid'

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
      if (options.model && !supportsSpeechVoice('volcengine', options.model, options.voiceId)) {
        throw new VoiceRuntimeError(
          'invalid-voice',
          `Voice ${options.voiceId} is incompatible with Volcengine model ${options.model}.`,
          { vendorId: 'volcengine' }
        )
      }
      if (options.model === 'seed-tts-1.1') {
        if (!appId) {
          throw new VoiceRuntimeError('invalid-config', 'Volcengine Seed TTS 1.1 requires appId and accessToken.', {
            vendorId: 'volcengine'
          })
        }
        const payload = await requestJson<VolcengineTtsStreamChunk>(
          {
            url: `${baseUrl}/api/v1/tts`,
            method: 'POST',
            headers: buildHeaders(
              { Authorization: `Bearer;${accessToken}`, 'Content-Type': 'application/json' },
              credential.headers
            ),
            body: {
              app: { appid: appId, token: 'cherry-studio', cluster: credential.cluster ?? 'volcano_tts' },
              user: { uid: 'cherry-studio' },
              audio: {
                voice_type: options.voiceId,
                encoding: encoding === 'pcm16' ? 'pcm' : encoding,
                rate: sampleRate,
                speed_ratio: options.speed ?? 1
              },
              request: { reqid: createUuid(), text, operation: 'query', model: options.model }
            },
            vendorId: 'volcengine',
            signal: options.signal
          },
          deps?.fetch
        )
        if (payload.code !== 3000 || !payload.data) {
          const code =
            payload.code === 3001
              ? 'invalid-config'
              : payload.code === 3050
                ? 'invalid-voice'
                : payload.code === 3030 || payload.code === 3032
                  ? 'timeout'
                  : 'protocol'
          throw new VoiceRuntimeError(code, 'Volcengine batch synthesis failed.', { vendorId: 'volcengine' })
        }
        const data = decodeBase64(payload.data)
        yield encoding === 'pcm16'
          ? { data, encoding, sampleRate, pcmFormat: { sampleRate, channels: 1, bitDepth: 16 } }
          : { data, encoding, sampleRate }
        return
      }

      const defaultResourceId =
        options.model === 'seed-tts-2.0' || options.model === 'doubao-tts-bigmodel'
          ? 'seed-tts-2.0'
          : 'volc.service_type.10029'
      const resourceId = credential.resourceId?.trim() || defaultResourceId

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
          'X-Api-Resource-Id': resourceId,
          'X-Api-Request-Id': createUuid()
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
                ...(options.speed !== undefined ? { speech_rate: Math.round((options.speed - 1) * 100) } : {})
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
