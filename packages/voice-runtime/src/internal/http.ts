import { isAbortError, mapHttpStatusToVoiceErrorCode, VoiceRuntimeError } from '../contracts/errors'
import type { FetchLike } from '../contracts/sessions'
import type { VoiceCredential, VoiceVendorId } from '../contracts/vendors'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase())
}

export function parseSafeBaseUrl(rawUrl: string): URL | null {
  const candidate = rawUrl.trim().replace(/\/+$/, '')
  if (!candidate) return null
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if (parsed.username || parsed.password || candidate.includes('?') || candidate.includes('#')) {
    return null
  }
  const allowed = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  return allowed ? parsed : null
}

export function stripV1Suffix(baseUrl: string): string {
  return baseUrl.replace(/\/v1$/, '')
}

export function resolveFetch(fetchImpl?: FetchLike): FetchLike {
  const fn = fetchImpl ?? globalThis.fetch
  if (typeof fn !== 'function') {
    throw new VoiceRuntimeError('unsupported', 'Global fetch is unavailable in this runtime.')
  }
  return fn
}

export function normalizeBaseUrl(rawUrl: string | undefined, fallbackUrl: string, vendorId?: VoiceVendorId): string {
  const candidate = (rawUrl?.trim() || fallbackUrl).replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch (cause) {
    throw new VoiceRuntimeError('invalid-config', `Invalid base URL for ${vendorId ?? 'voice'}`, {
      vendorId,
      cause
    })
  }
  if (parsed.username || parsed.password || candidate.includes('?') || candidate.includes('#')) {
    throw new VoiceRuntimeError(
      'invalid-config',
      'Base URL must not contain credentials, query parameters, or fragments.',
      { vendorId }
    )
  }
  const allowed = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  if (!allowed) {
    throw new VoiceRuntimeError('invalid-config', 'Voice base URL must use HTTPS (or HTTP on localhost).', { vendorId })
  }
  return parsed.toString().replace(/\/+$/, '')
}

export function requireApiKey(credential: VoiceCredential, vendorId: VoiceVendorId): string {
  const key = credential.apiKey?.trim()
  if (!key) {
    throw new VoiceRuntimeError('invalid-config', `Missing API key for ${vendorId}.`, {
      vendorId
    })
  }
  return key
}

export function buildHeaders(
  base: Record<string, string>,
  extra?: Readonly<Record<string, string>>
): Record<string, string> {
  return extra ? { ...base, ...extra } : base
}

export async function readErrorNote(response: Response): Promise<string> {
  try {
    const text = await response.text()
    return text.slice(0, 300).replace(/\s+/g, ' ').trim()
  } catch {
    return response.statusText || `HTTP ${response.status}`
  }
}

export async function requestJson<T>(
  input: {
    url: string
    method?: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: unknown
    vendorId: VoiceVendorId
    signal?: AbortSignal
  },
  fetchImpl?: FetchLike
): Promise<T> {
  const response = await requestStreamResponse(
    {
      url: input.url,
      method: input.method ?? 'GET',
      headers: input.headers,
      body: input.body !== undefined ? JSON.stringify(input.body) : undefined,
      vendorId: input.vendorId,
      signal: input.signal
    },
    fetchImpl
  )

  try {
    return (await response.json()) as T
  } catch (error) {
    throw new VoiceRuntimeError('protocol', `${input.vendorId} returned invalid JSON.`, {
      vendorId: input.vendorId,
      cause: error
    })
  }
}

export async function requestStreamResponse(
  input: {
    url: string
    method?: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: BodyInit
    vendorId: VoiceVendorId
    signal?: AbortSignal
  },
  fetchImpl?: FetchLike
): Promise<Response> {
  const fn = resolveFetch(fetchImpl)
  if (input.signal?.aborted) {
    throw new VoiceRuntimeError('aborted', 'Voice request aborted.', { vendorId: input.vendorId })
  }
  let response: Response
  try {
    response = await fn(input.url, {
      method: input.method ?? 'POST',
      headers: input.headers,
      body: input.body,
      redirect: 'error',
      signal: input.signal
    })
  } catch (error) {
    if (isAbortError(error) || input.signal?.aborted) {
      throw new VoiceRuntimeError('aborted', 'Voice request aborted.', {
        vendorId: input.vendorId,
        cause: error
      })
    }
    throw new VoiceRuntimeError('network', `Network error calling ${input.vendorId}.`, {
      vendorId: input.vendorId,
      cause: error
    })
  }

  if (!response.ok) {
    const note = await readErrorNote(response)
    throw new VoiceRuntimeError(
      mapHttpStatusToVoiceErrorCode(response.status),
      note || `${input.vendorId} returned HTTP ${response.status}`,
      { statusCode: response.status, vendorId: input.vendorId }
    )
  }

  return response
}

async function* readLines(response: Response, signal?: AbortSignal): AsyncIterable<string> {
  if (!response.body) {
    const fullText = await response.text()
    for (const line of fullText.split(/\r?\n/)) {
      yield line
    }
    return
  }

  const decoder = new TextDecoder()
  let buffer = ''
  const reader = response.body.getReader()
  try {
    while (true) {
      if (signal?.aborted) break
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex >= 0) {
        yield buffer.slice(0, newlineIndex).trimEnd()
        buffer = buffer.slice(newlineIndex + 1)
        newlineIndex = buffer.indexOf('\n')
      }
    }
    buffer += decoder.decode()
    for (const line of buffer.split(/\r?\n/)) {
      yield line.trimEnd()
    }
  } finally {
    reader.releaseLock()
  }
}

export async function* parseSseDataStream(response: Response, signal?: AbortSignal): AsyncIterable<string> {
  for await (const line of readLines(response, signal)) {
    if (line.startsWith('data:')) {
      const data = line.slice(5).trim()
      if (data && data !== '[DONE]') yield data
    }
  }
}

export async function* parseNdjsonStream(response: Response, signal?: AbortSignal): AsyncIterable<string> {
  for await (const line of readLines(response, signal)) {
    const trimmed = line.trim()
    if (trimmed) yield trimmed
  }
}
