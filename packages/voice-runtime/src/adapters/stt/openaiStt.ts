import { getVoiceVendor } from '../../catalog/vendors'
import { VoiceRuntimeError } from '../../contracts/errors'
import type { SttBatchAdapter, SttBatchInput, SttBatchResult, VoiceTransportDeps } from '../../contracts/sessions'
import type { VoiceCredential, VoiceVendorId } from '../../contracts/vendors'
import { buildHeaders, normalizeBaseUrl, requestStreamResponse } from '../../internal/http'
import { createUuid } from '../../internal/uuid'

interface OpenAiTranscriptionJson {
  readonly text?: string
  readonly language?: string
  readonly duration?: number
}

const textEncoder = new TextEncoder()

function sanitizeFilename(value: string): string {
  const cleaned = value.replace(/[\r\n"\\]/g, '_').trim()
  return cleaned || 'speech.wav'
}

function sanitizeMediaType(value: string): string {
  const cleaned = value.split(/[\r\n]/, 1)[0]?.trim()
  return cleaned || 'application/octet-stream'
}

function buildMultipartBody(
  fields: ReadonlyArray<readonly [string, string]>,
  file: { name: string; filename: string; mimeType: string; data: Uint8Array }
): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const boundary = `----cherrystudio-voice-${createUuid().replace(/-/g, '')}`
  const parts: Uint8Array[] = []

  for (const [name, value] of fields) {
    parts.push(
      textEncoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
    )
  }

  parts.push(
    textEncoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${sanitizeFilename(file.filename)}"\r\nContent-Type: ${sanitizeMediaType(file.mimeType)}\r\n\r\n`
    )
  )
  parts.push(file.data)
  parts.push(textEncoder.encode(`\r\n--${boundary}--\r\n`))

  let totalLength = 0
  for (const part of parts) {
    totalLength += part.byteLength
  }

  const body = new Uint8Array(new ArrayBuffer(totalLength))
  let offset = 0
  for (const part of parts) {
    body.set(part, offset)
    offset += part.byteLength
  }

  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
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

      const fields: Array<readonly [string, string]> = [
        ['model', input.model ?? 'gpt-4o-mini-transcribe'],
        ['response_format', 'json']
      ]
      if (input.language) fields.push(['language', input.language])
      if (input.model?.startsWith('gpt-4o-transcribe-diarize')) fields.push(['chunking_strategy', 'auto'])
      else if (input.prompt) fields.push(['prompt', input.prompt])

      const { body, contentType } = buildMultipartBody(fields, {
        name: 'file',
        filename: input.filename ?? 'speech.wav',
        mimeType: input.mimeType,
        data: input.audio
      })

      const headers = buildHeaders(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, credential.headers)
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-type') delete headers[key]
      }
      headers['Content-Type'] = contentType

      const response = await requestStreamResponse(
        {
          url: `${baseUrl}/audio/transcriptions`,
          method: 'POST',
          headers,
          body,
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
