import { getVoiceVendor } from '../../catalog/vendors'
import { isAbortError, mapHttpStatusToVoiceErrorCode, VoiceRuntimeError } from '../../contracts/errors'
import type { SttBatchAdapter, SttBatchInput, SttBatchResult, VoiceTransportDeps } from '../../contracts/sessions'
import type { VoiceCredential, VoiceVendorId } from '../../contracts/vendors'
import { buildHeaders, readErrorNote, resolveFetch, normalizeBaseUrl } from '../../internal/http'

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

      const fn = resolveFetch(deps?.fetch)
      const form = new FormData()
      const copy = new Uint8Array(input.audio)
      form.append('file', new Blob([copy], { type: input.mimeType }), input.filename ?? 'speech.wav')
      form.append('model', input.model ?? 'gpt-4o-mini-transcribe')
      form.append('response_format', 'json')
      if (input.language) form.append('language', input.language)
      if (input.model?.startsWith('gpt-4o-transcribe-diarize')) form.append('chunking_strategy', 'auto')
      else if (input.prompt) form.append('prompt', input.prompt)

      const headers = buildHeaders(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, credential.headers)

      let response: Response
      try {
        response = await fn(`${baseUrl}/audio/transcriptions`, {
          method: 'POST',
          headers,
          body: form,
          signal: input.signal
        })
      } catch (error) {
        if (isAbortError(error) || input.signal?.aborted) {
          throw new VoiceRuntimeError('aborted', 'Transcription aborted.', {
            vendorId,
            cause: error
          })
        }
        throw new VoiceRuntimeError('network', `Network error calling ${vendorId} STT.`, {
          vendorId,
          cause: error
        })
      }

      if (!response.ok) {
        const note = await readErrorNote(response)
        throw new VoiceRuntimeError(
          mapHttpStatusToVoiceErrorCode(response.status),
          note || `${vendorId} STT returned HTTP ${response.status}`,
          { statusCode: response.status, vendorId }
        )
      }

      const bodyText = await response.text()
      try {
        const parsed = JSON.parse(bodyText) as OpenAiTranscriptionJson
        if (typeof parsed.text === 'string') {
          return {
            text: parsed.text.trim(),
            ...(parsed.language ? { language: parsed.language } : {}),
            ...(typeof parsed.duration === 'number' ? { durationSeconds: parsed.duration } : {})
          }
        }
      } catch {
        // Some OpenAI-compatible servers return text/plain.
        return { text: bodyText.trim() }
      }

      throw new VoiceRuntimeError('protocol', `${vendorId} STT returned an unexpected response.`, {
        vendorId
      })
    }
  }
}
