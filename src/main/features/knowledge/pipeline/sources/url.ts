import PQueue from 'p-queue'
import { sanitizeUrl } from 'strict-url-sanitise'

import { isWebSearchError } from '@cherrystudio/web-search'
import { loggerService } from '@logger'
import { t } from '@main/i18n'
import { webSearchService } from '@main/services/webSearch'

const logger = loggerService.withContext('KnowledgeWebSearch')
const DEFAULT_FETCH_TIMEOUT_MS = 30000
const KNOWLEDGE_WEB_FETCH_CONCURRENCY = 3
const KNOWLEDGE_WEB_FETCH_INTERVAL_CAP = 10
const KNOWLEDGE_WEB_FETCH_INTERVAL_MS = 60_000

const knowledgeWebFetchQueue = new PQueue({
  concurrency: KNOWLEDGE_WEB_FETCH_CONCURRENCY,
  intervalCap: KNOWLEDGE_WEB_FETCH_INTERVAL_CAP,
  interval: KNOWLEDGE_WEB_FETCH_INTERVAL_MS
})

export interface KnowledgeWebPage {
  title: string
  markdown: string
}

export function sanitizeKnowledgeUrl(rawUrl: string): string {
  try {
    const sanitizedUrl = sanitizeUrl(rawUrl)
    const parsedRawUrl = new URL(rawUrl)

    if (parsedRawUrl.pathname === '/' && !rawUrl.endsWith('/') && !parsedRawUrl.search && !parsedRawUrl.hash) {
      return sanitizedUrl.replace(/\/$/, '')
    }

    return sanitizedUrl
  } catch {
    throw new Error(`Invalid knowledge url: ${rawUrl}`)
  }
}

export async function fetchKnowledgeWebPage(url: string, signal?: AbortSignal): Promise<KnowledgeWebPage> {
  try {
    const safeUrl = sanitizeKnowledgeUrl(url)

    const response = await knowledgeWebFetchQueue.add(
      async () => {
        const timeoutSignal = AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS)
        const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

        return await webSearchService.fetchUrlsUnprocessed(
          { providerId: 'jina', urls: [safeUrl] },
          { signal: fetchSignal }
        )
      },
      signal ? { signal } : undefined
    )
    if (!response) {
      throw new Error(`Knowledge web fetch queue returned no response for ${safeUrl}`)
    }

    const result = response.results[0]
    if (!result) {
      throw new Error(`Knowledge web fetch returned no result for ${safeUrl}`)
    }

    return {
      title: result.title.trim(),
      markdown: result.content.trim()
    }
  } catch (error) {
    const normalizedError = error instanceof Error ? error : new Error(String(error))
    logger.error(`Failed to load knowledge web page: ${url}`, normalizedError)
    if (isWebSearchError(error) && error.code === 'target_http_error' && error.status !== undefined) {
      throw new Error(t('knowledge.source.target_http_error', { host: new URL(url).hostname, status: error.status }), {
        cause: error
      })
    }
    throw error
  }
}
