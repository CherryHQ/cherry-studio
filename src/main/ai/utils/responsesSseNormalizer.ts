import { AsyncLocalStorage } from 'node:async_hooks'

import type { FetchFunction } from '@ai-sdk/provider-utils'

const KEEPALIVE_MARKER = ': keepalive'

export interface ResponsesStoreObserver {
  responseStore: boolean | undefined
}

const responsesStoreStorage = new AsyncLocalStorage<ResponsesStoreObserver>()

/**
 * Run a Responses model call while capturing response-level `store` flags from
 * SSE lifecycle events observed in `withResponsesSseNormalizer`.
 */
export function runWithResponsesStoreObserver<T>(observer: ResponsesStoreObserver, fn: () => T): T {
  return responsesStoreStorage.run(observer, fn)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function recordObservedStore(parsed: unknown, observer: ResponsesStoreObserver | undefined): void {
  if (!observer || !isPlainObject(parsed)) return
  const response = parsed.response
  if (isPlainObject(response) && typeof response.store === 'boolean') {
    observer.responseStore = response.store
  }
}

function normalizeSseBlock(block: string, observer: ResponsesStoreObserver | undefined): string | null {
  const lines = block.split(/\r\n|\r|\n/)
  let eventName: string | undefined
  const dataLines: string[] = []
  let hasDataField = false

  for (const line of lines) {
    if (line.startsWith('event:')) {
      const candidate = line.slice(6).trim()
      if (candidate) eventName = candidate
    } else if (line.startsWith('data:')) {
      hasDataField = true
      const raw = line.slice(5)
      dataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw)
    }
  }

  if (!hasDataField) return block

  const payload = dataLines.join('\n')
  const trimmed = payload.trim()

  // Drop empty data frames that break JSON.parse; preserve wrapped keepalives (config.test.ts).
  if (trimmed === '') return null
  if (trimmed === '[DONE]' || trimmed === KEEPALIVE_MARKER) return block

  const shouldObserveStore = observer !== undefined && payload.includes('"store"')
  const shouldBackfillType = Boolean(eventName && eventName !== 'message')
  if (!shouldObserveStore && !shouldBackfillType) return block

  try {
    const parsed: unknown = JSON.parse(payload)
    if (shouldObserveStore) recordObservedStore(parsed, observer)
    if (!shouldBackfillType || !isPlainObject(parsed) || typeof parsed.type === 'string') return block
    // Backfill `type` from SSE `event:` when proxies omit it from the JSON body (#20940).
    const patched = JSON.stringify({ type: eventName, ...parsed })
    const outLines: string[] = []
    let emittedData = false
    for (const line of lines) {
      if (line.startsWith('data:')) {
        if (!emittedData) {
          outLines.push(`data: ${patched}`)
          emittedData = true
        }
      } else {
        outLines.push(line)
      }
    }
    return outLines.join('\n')
  } catch {
    return block
  }
}

function responsesSseTransform(observer: ResponsesStoreObserver | undefined): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ''

  const flushBlocks = (controller: TransformStreamDefaultController<Uint8Array>, flushAll: boolean) => {
    const delimiter = /\r\n\r\n|\n\n|\r\r/g
    let lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = delimiter.exec(buffer)) !== null) {
      const block = buffer.slice(lastIndex, match.index)
      const normalized = normalizeSseBlock(block, observer)
      if (normalized !== null) {
        controller.enqueue(encoder.encode(`${normalized}${match[0]}`))
      }
      lastIndex = match.index + match[0].length
    }
    buffer = buffer.slice(lastIndex)
    if (flushAll && buffer.length > 0) {
      const normalized = normalizeSseBlock(buffer, observer)
      if (normalized !== null) {
        controller.enqueue(encoder.encode(normalized))
      }
      buffer = ''
    }
  }

  const transformer: Transformer<Uint8Array, Uint8Array> & { cancel(): void } = {
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true })
      flushBlocks(controller, false)
    },
    flush(controller) {
      buffer += decoder.decode()
      flushBlocks(controller, true)
    },
    cancel() {
      buffer = ''
    }
  }
  return new TransformStream(transformer)
}

/**
 * Normalizes OpenAI Responses SSE streams before `@ai-sdk/*` parses them:
 * strips empty / wrapped `: keepalive` data frames and backfills missing JSON `type`
 * fields from the SSE `event:` header.
 */
export function withResponsesSseNormalizer(baseFetch: FetchFunction): FetchFunction {
  return async (input, init) => {
    const observer = responsesStoreStorage.getStore()
    const response = await baseFetch(input, init)
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (!response.ok || !response.body || mediaType !== 'text/event-stream') return response

    const headers = new Headers(response.headers)
    headers.delete('content-length')
    headers.delete('content-encoding')
    return new Response(response.body.pipeThrough(responsesSseTransform(observer)), {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }
}
