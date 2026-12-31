import { net } from 'electron'

const MAX_MARKETPLACE_JSON_BYTES = 16 * 1024 * 1024

/** Requests the public catalog service and aborts the request once `read` settles. */
export async function readMarketplace<T>(
  url: string,
  read: (response: Response) => Promise<T>,
  timeout = 15_000
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const response = await net.fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`CherryIN HTTP ${response.status}`)
    return await read(response)
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export async function readMarketplaceJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('Empty CherryIN response')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_MARKETPLACE_JSON_BYTES) throw new Error('CherryIN response exceeds the size limit')
      chunks.push(value)
    }
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, size)))
  } finally {
    // readMarketplace aborts the request on every exit, including an oversized body.
    reader.releaseLock()
  }
}
