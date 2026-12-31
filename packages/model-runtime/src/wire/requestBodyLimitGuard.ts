import { APICallError } from '@ai-sdk/provider'
import type { FetchFunction } from '@ai-sdk/provider-utils'

import { utf8ByteLength } from './utf8'

const MiB = 1024 * 1024

function formatLimitMiB(bytes: number): string {
  const mib = bytes / MiB
  return Number.isInteger(mib) ? `${mib} MiB` : `${mib.toFixed(2)} MiB`
}

function formatExceededMiB(bytes: number): string {
  return `${(Math.ceil((bytes / MiB) * 100) / 100).toFixed(2)} MiB`
}

async function measureSerializedBodyBytes(input: RequestInfo | URL, init?: RequestInit): Promise<number | undefined> {
  const body = init?.body
  if (body !== undefined) {
    if (body === null) return 0
    if (typeof body === 'string') return utf8ByteLength(body)
    if (body instanceof ArrayBuffer) return body.byteLength
    if (ArrayBuffer.isView(body)) return body.byteLength
    if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size
    if (body instanceof URLSearchParams) return utf8ByteLength(body.toString())
    return undefined
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return (await input.clone().arrayBuffer()).byteLength
  }
  return 0
}

/** Rejects serialized HTTP request bodies exceeding a provider's declared hard ceiling before dispatch. */
export function withRequestBodyLimitGuard(innerFetch: FetchFunction, bodyLimit: number): FetchFunction {
  return async (input, init) => {
    const actualBytes = await measureSerializedBodyBytes(input, init)
    if (actualBytes !== undefined && actualBytes > bodyLimit) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      throw new APICallError({
        message: `Request body (${formatExceededMiB(actualBytes)}) exceeds the ${formatLimitMiB(bodyLimit)} limit for this provider.`,
        url,
        requestBodyValues: undefined,
        statusCode: 413,
        isRetryable: false
      })
    }
    return innerFetch(input, init)
  }
}
