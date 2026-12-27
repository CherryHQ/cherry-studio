import { net } from 'electron'
import * as z from 'zod'

import { t } from '@main/i18n'
import { MINICPM_DEFAULT_MODEL } from '@shared/data/presets/fileProcessing'

import { NoOcrTextError } from '../../../errors'
import { loadOcrImage } from '../../../utils/ocr'
import { getApiKey, getRequiredApiHost, getRequiredCapability } from '../../../utils/provider'
import type { FileProcessingCapabilityHandler } from '../../types'

const completionSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }) }))
})

async function recognize(url: string, model: string, image: Buffer, apiKey: string | undefined, signal: AbortSignal) {
  const content = [
    { type: 'image_url', image_url: { url: `data:image/png;base64,${image.toString('base64')}` } },
    { type: 'text', text: 'Text Recognition:' }
  ]
  const request = { model, messages: [{ role: 'user', content }] }
  const post = (body: object) =>
    net.fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      credentials: 'omit',
      redirect: 'manual',
      body: JSON.stringify(body),
      signal
    })

  let response = await post({ ...request, mm_processor_kwargs: { max_slice_nums: 9, downsample_mode: '4x' } })
  // Only resend an image when the server explicitly rejects the vLLM/SGLang extension.
  if (response.status === 400 || response.status === 422) {
    const error = await response.text()
    if (
      error.includes('mm_processor_kwargs') &&
      /unknown|unrecognized|unsupported|not supported|not permitted|disabled by default|extra_forbidden|unexpected/i.test(
        error
      )
    ) {
      signal.throwIfAborted()
      response = await post(request)
    }
  }
  return response
}

export const minicpmImageToTextHandler: FileProcessingCapabilityHandler<'image_to_text'> = {
  mode: 'background',
  async prepare(file, config, signal) {
    signal?.throwIfAborted()
    const capability = getRequiredCapability(config, 'image_to_text', 'minicpm')
    const url = `${getRequiredApiHost(capability)}/chat/completions`
    const model = capability.modelId?.trim() || MINICPM_DEFAULT_MODEL
    const apiKey = getApiKey(config, 'minicpm')

    return {
      mode: 'background',
      async execute(ctx) {
        ctx.signal.throwIfAborted()
        const image = await loadOcrImage(file)
        ctx.signal.throwIfAborted()
        ctx.reportProgress(20)
        const response = await recognize(url, model, image, apiKey, ctx.signal).catch(() => {
          ctx.signal.throwIfAborted()
          throw new Error(t('file_processing.errors.minicpm_unreachable'))
        })
        const status = response.status
        if (!response.ok) {
          if (!response.bodyUsed) await response.body?.cancel()
          throw new Error(t('file_processing.errors.minicpm_request_failed', { status }))
        }
        const payload: unknown = await response.json().catch(() => undefined)
        ctx.signal.throwIfAborted()
        const completion = completionSchema.safeParse(payload)
        const text = completion.data?.choices[0]?.message.content
        if (text === undefined) {
          throw new Error(t('file_processing.errors.minicpm_invalid_response', { status }))
        }
        if (!text.trim()) {
          throw new NoOcrTextError(t('file_processing.errors.minicpm_empty_text', { status }))
        }
        ctx.reportProgress(95)
        return { kind: 'text', text }
      }
    }
  }
}
