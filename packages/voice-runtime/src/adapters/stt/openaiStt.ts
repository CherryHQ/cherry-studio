import { getVoiceVendor } from '../../catalog/vendors'
import { VoiceRuntimeError } from '../../contracts/errors'
import type { SttBatchAdapter, SttBatchInput, SttBatchResult, VoiceTransportDeps } from '../../contracts/sessions'
import type { VoiceCredential, VoiceVendorId } from '../../contracts/vendors'
import { buildHeaders, normalizeBaseUrl, requestStreamResponse } from '../../internal/http'

interface OpenAiTranscriptionJson {
  readonly text?: string
  readonly language?: string
  readonly duration?: number
}

export function createOpenAiSttBatchAdapter(
  credential: VoiceCredential,
  deps?: VoiceTransportDeps,
  vendorId: Extract<VoiceVendorId, 'openai' | 'openai-compatible'> = 'openai'
): SttBatchAdapter {
  const vendor = getVoiceVendor(vendorId)
  const baseUrl = normalizeBaseUrl(credential.baseUrl, vendor.defaultBaseUrl, vendorId)

  return {
    async transcribe(input: SttBatchInput): Promise<SttBatchResult> {
      if (input.signal?.aborted) {
        throw new VoiceRuntimeError('aborted', 'Transcription aborted.', { vendorId })
      }
      const apiKey = credential.apiKey?.trim()
      if (vendorId === 'openai' && !apiKey) {
        throw new VoiceRuntimeError('invalid-config', 'Missing API key for openai.', { vendorId })
      }

      const form = new FormData()
      const copy = new Uint8Array(input.audio)
      form.append('file', new Blob([copy], { type: input.mimeType }), input.filename ?? 'speech.wav')
      form.append('model', input.model ?? 'gpt-4o-mini-transcribe')
      form.append('response_format', 'json')
      if (input.language) form.append('language', input.language)
      if (input.model?.startsWith('gpt-4o-transcribe-diarize')) form.append('chunking_strategy', 'auto')
      else if (input.prompt) form.append('prompt', input.prompt)

      const headers = buildHeaders(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, credential.headers)
      const response = await requestStreamResponse(
        {
          url: `${baseUrl}/audio/transcriptions`,
          method: 'POST',
          headers,
          body: form,
          vendorId,
          signal: input.signal
        },
        deps?.fetch
      )

      const bodyText = await response.text()
      const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
      if (mediaType === 'text/plain') {
        return { text: bodyText.trim() }
      }
      if (mediaType && mediaType !== 'application/json' && !mediaType.endsWith('+json')) {
        throw new VoiceRuntimeError('protocol', `${vendorId} STT returned unsupported media type ${mediaType}.`, {
          vendorId
        })
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(bodyText)
      } catch (cause) {
        throw new VoiceRuntimeError('protocol', `${vendorId} STT returned invalid JSON.`, {
          vendorId,
          cause
        })
      }

      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as OpenAiTranscriptionJson
        if (typeof record.text === 'string') {
          return {
            text: record.text.trim(),
            ...(record.language ? { language: record.language } : {}),
            ...(typeof record.duration === 'number' ? { durationSeconds: record.duration } : {})
          }
        }
      }

      throw new VoiceRuntimeError('protocol', `${vendorId} STT returned an unexpected response.`, {
        vendorId
      })
    }
  }
}
