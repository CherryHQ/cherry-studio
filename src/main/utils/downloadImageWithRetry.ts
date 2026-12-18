import { loggerService } from '@logger'
import type { PaintingFailedDownload } from '@shared/ai/paintingGenerateError'

import {
  downloadImageAsBase64,
  downloadPublicImageAsBase64,
  type ImageAttachment,
  type ImageFailure
} from './downloadAsBase64'

const logger = loggerService.withContext('downloadImageWithRetry')
const transientStatuses = new Set([408, 429, 500, 502, 503, 504])

interface ImageDownloadRetryOptions {
  maxRetries: number
  baseDelayMs: number
  maxDelayMs: number
  backoffMultiplier?: number
}

function waitForRetry(delayMs: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, delayMs)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

export async function downloadImageWithRetry(
  url: string,
  options: { signal?: AbortSignal; publicOnly?: boolean; baseURL?: string; apiKey?: string },
  policy: ImageDownloadRetryOptions = { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 4000 }
): Promise<{ image: ImageAttachment | null; failure?: PaintingFailedDownload }> {
  const { signal, publicOnly, baseURL, apiKey } = options
  const host = URL.parse(url)?.host
  const limit = Number.isSafeInteger(policy.maxRetries) ? policy.maxRetries : 0
  for (let attempt = 0; !signal?.aborted; attempt++) {
    let failure: ImageFailure = { reason: 'unsafe_url' }
    const onFailure = (value: ImageFailure) => {
      failure = value
    }
    const image = publicOnly
      ? await downloadPublicImageAsBase64(url, signal, onFailure)
      : await downloadImageAsBase64(url, { signal, baseURL, apiKey, onFailure })
    if (signal?.aborted) break
    if (image) return { image }
    if (
      failure.reason === 'unsafe_url' ||
      (apiKey && (url.includes(apiKey) || url.includes(encodeURIComponent(apiKey))))
    ) {
      break
    }
    const retryable = failure.reason === 'network' || transientStatuses.has(failure.httpStatus ?? 0)
    if (!retryable || attempt >= limit) return { image: null, failure: { url, host, ...failure } }
    const delayMs = Math.min(policy.maxDelayMs, policy.baseDelayMs * (policy.backoffMultiplier ?? 2) ** attempt)
    logger.warn('Retrying image download', { host, attempt: attempt + 1, delayMs })
    await waitForRetry(delayMs, signal)
  }
  return { image: null }
}
