import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'

import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { InvalidArgumentError, InvalidResponseDataError, TypeValidationError } from '@ai-sdk/provider'
import { node } from '@elysia/node'
import { startMockChatServer } from '@test-helpers/http/mockChatServer'
import { APICallError, generateText, streamText, type UIMessageChunk } from 'ai'
import { Elysia } from 'elysia'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { normalizeProviderError } from '@main/ai/runtime/aiSdk/params/features/providerErrorBoundary'
import { SseListener } from '@main/ai/streamManager/listeners/SseListener'
import { pipeStreamLoop } from '@main/ai/streamManager/pipeStreamLoop'
import { serializeError } from '@main/ai/utils/serializeError'
import { isDev } from '@main/core/platform'
import { OAuthAuthenticationRequiredError } from '@main/services/oauth/errors'
import { withIdleTimeout } from '@main/utils/withIdleTimeout'
import { PROXY_403_ERROR_MESSAGE, PROXY_403_LARGE_REQUEST_ERROR_MESSAGE } from '@shared/ai/providerError'
import { DataApiError } from '@shared/data/api/errors'
import type { SerializedError } from '@shared/types/error'

import type { OutputFormat } from '../adapters'
import { buildStreamErrorFrame, gatewayErrorHandler, internalGatewayError, objectGatewayError } from '../errors'
import { CountTokensBodySchema, MessagesBodySchema } from '../routes/schemas'

it('reports a status-only 413 as request_too_large to Anthropic streaming clients', () => {
  const frame = buildStreamErrorFrame('anthropic', {
    name: 'AI_APICallError',
    message: 'Request body exceeds the upstream limit',
    statusCode: 413,
    isRetryable: false
  })

  expect(JSON.parse(frame.split('data: ')[1])).toEqual({
    type: 'error',
    error: { type: 'request_too_large', message: 'Request body exceeds the upstream limit' }
  })
})

const timeoutMessage = 'Upstream request timed out'
const abortMessage = 'Upstream stream aborted'
const genericMessage = 'Internal server error'
const successfulResponseMessage = 'Failed to process successful response'
const phrases = ['Upstream idle timeout exceeded', 'Stream idle timeout exceeded', 'Idle timeout exceeded']
const markers = {
  stack: 'MARKER_STACK',
  url: 'MARKER_URL',
  requestBodyValues: 'MARKER_REQUEST',
  responseBody: 'MARKER_RESPONSE',
  responseHeaders: 'MARKER_HEADERS',
  cause: 'MARKER_CAUSE',
  extra: 'MARKER_EXTRA'
}
const dialects: { format: OutputFormat; path: string }[] = [
  { format: 'anthropic', path: '/v1/messages' },
  { format: 'openai', path: '/v1/chat/completions' },
  { format: 'openai-responses', path: '/v1/responses' },
  { format: 'gemini', path: '/v1beta/models/fixture:generateContent' }
]
type Mode = 'non-streaming' | 'before-commit' | 'after-commit'
type Case = {
  id: string
  origin: string
  input: () => unknown | Promise<unknown>
  status: number
  message: string
  boundary?: boolean
  providerType?: string
  requestId?: string
  quota?: boolean
}
const realInputs = new Map<string, unknown>()
const cases: Case[] = []
function add(id: string, value: unknown, status = 500, message = genericMessage, boundary = false) {
  cases.push({ id, origin: 'constructed boundary', input: () => value, status, message, boundary })
}
add(
  'oauth-sign-in-required',
  serializeError(new OAuthAuthenticationRequiredError('openai-codex')),
  401,
  'Authentication required for provider "openai-codex". Sign in again in provider settings.'
)
for (const [id, message] of [
  ['fetch-timeout', timeoutMessage],
  ['fetch-abort', abortMessage],
  ['sdk-sse', timeoutMessage]
]) {
  cases.push({
    id,
    origin:
      id === 'sdk-sse' ? 'real SDK SSE fixture + serializeError' : 'real socket fetch + wrapper/loop + serializeError',
    input: () => realInputs.get(id),
    status: 504,
    message
  })
}
for (const status of [401, 429, 500, 503]) {
  cases.push({
    id: `provider-${status}`,
    origin: 'real SDK HTTP fixture + serializeError',
    input: () => realInputs.get(`provider-${status}`),
    status,
    message: `Provider fixture ${status}`
  })
}
cases.push({
  id: 'sdk-anthropic-200-non-message',
  origin: 'real Anthropic SDK HTTP 200 non-Message fixture + serializeError',
  input: () => realInputs.get('sdk-anthropic-200-non-message'),
  status: 502,
  message: 'Type validation failed: unexpected data structure. Check the provider endpoint and model.'
})
for (const shape of ['raw', 'serialized']) {
  cases.push({
    id: `google-options-${shape}`,
    origin: 'real Google SDK local options rejection',
    input: () => realInputs.get(`google-options-${shape}`),
    status: 400,
    message: 'invalid google provider options'
  })
}
for (const [id, message, expected] of [
  [
    'secret',
    'Invalid argument Authorization: Bearer sk-private-fixture',
    'Invalid argument Authorization: "<redacted>"'
  ],
  ['payload', 'Invalid argument: {"prompt":"MARKER_PRIVATE_MESSAGE"}', 'Invalid request parameters'],
  ['empty', '', 'Invalid request parameters']
]) {
  add(`argument-${id}`, new InvalidArgumentError({ argument: 'providerOptions', message }), 400, expected)
}
add(
  'argument-explicit-status',
  { name: 'AI_InvalidArgumentError', statusCode: 503, message: 'Unavailable' },
  503,
  'Unavailable'
)
add(
  'standalone-response-validation',
  serializeError(new TypeValidationError({ value: 'MARKER_PRIVATE_MESSAGE', cause: new Error('invalid response') }))
)
for (const status of [200, 201, 204, 206, 299]) {
  add(
    `provider-status-${status}`,
    Object.assign(new Error(successfulResponseMessage), markers, { status }),
    502,
    successfulResponseMessage
  )
  add(
    `provider-statusCode-${status}`,
    { name: 'AI_APICallError', message: successfulResponseMessage, stack: null, statusCode: status },
    502,
    successfulResponseMessage
  )
}
add(
  'success-status-before-error-statusCode',
  { status: 200, statusCode: 401, message: successfulResponseMessage },
  502,
  successfulResponseMessage
)
add(
  'error-status-before-success-statusCode',
  { status: 401, statusCode: 200, message: 'Provider fixture 401' },
  401,
  'Provider fixture 401'
)
for (const [id, name] of [
  ['timeout', 'TimeoutError'],
  ['abort', 'AbortError']
]) {
  add(
    `success-status-before-${id}`,
    { statusCode: 200, name, message: successfulResponseMessage },
    502,
    successfulResponseMessage
  )
}
cases.push({
  id: 'success-status-explicit-provider-type',
  origin: 'constructed boundary',
  input: () => ({
    statusCode: 200,
    error: { type: 'invalid_request_error', message: successfulResponseMessage }
  }),
  status: 502,
  message: successfulResponseMessage,
  providerType: 'invalid_request_error'
})
for (const name of ['ResponseAborted', 'AbortError', 'TimeoutError']) {
  const error = Object.assign(new Error('MARKER_PRIVATE_MESSAGE'), markers, { name })
  add(`direct-${name}`, error, 504, name === 'TimeoutError' ? timeoutMessage : abortMessage)
  add(`serialized-${name}`, serializeError(error), 504, name === 'TimeoutError' ? timeoutMessage : abortMessage)
}
add('direct-code-object', { ...markers, code: 'ABORT_ERR', message: 'MARKER_PRIVATE_MESSAGE' }, 504, abortMessage)
add(
  'direct-code-error',
  Object.assign(new Error('MARKER_PRIVATE_MESSAGE'), markers, { code: 'ABORT_ERR' }),
  504,
  abortMessage
)
add('serialized-code-stripped', serializeError(Object.assign(new Error('ordinary failure'), { code: 'ABORT_ERR' })))
for (const phrase of phrases) {
  add(`Error:${phrase}`, Object.assign(new Error(phrase), markers), 504, timeoutMessage)
  add(`StreamError:${phrase}`, { ...markers, name: 'StreamError', message: phrase }, 504, timeoutMessage)
  add(`serialized-string:${phrase}`, serializeError(phrase), 504, timeoutMessage)
  add(`serialized-object:${phrase}`, serializeError({ message: phrase }), 504, timeoutMessage)
  add(
    `APICallError:${phrase}`,
    serializeError(new APICallError({ message: phrase, url: 'http://fixture.invalid', requestBodyValues: {} })),
    504,
    timeoutMessage
  )
}
add('timeout-before-abort', { ...markers, name: 'AbortError', message: phrases[0] }, 504, timeoutMessage)
add(
  'status-before-statusCode',
  {
    ...markers,
    status: 401,
    statusCode: 503,
    name: 'TimeoutError',
    message: phrases[0],
    error: { message: 'Selected provider detail' }
  },
  401,
  'Selected provider detail'
)
add('statusCode-fallback', { ...markers, statusCode: 503, name: 'TimeoutError', message: phrases[0] }, 503, phrases[0])
add(
  'string-status-fallback',
  { ...markers, status: '401', statusCode: 429, code: 'ABORT_ERR', message: 'Provider rate limit' },
  429,
  'Provider rate limit'
)
add('provider-500-wins', { name: 'TimeoutError', status: 500, message: phrases[0] }, 500, phrases[0])
add('structured-hides-idle', { ...markers, message: phrases[0], error: { message: 'Provider-specific detail' } })
add(
  'structured-idle-wins',
  { ...markers, message: 'Different top-level detail', error: { message: phrases[0] } },
  504,
  timeoutMessage
)
add('structured-empty-wins', { message: phrases[0], error: { message: '' } })
add('status-structured-empty', { status: 503, message: phrases[0], error: { message: '' } }, 503)
cases.push({
  id: 'provider-type-request-id',
  origin: 'constructed boundary',
  input: () => ({
    ...markers,
    name: 'TimeoutError',
    message: 'MARKER_PRIVATE_MESSAGE',
    error: { type: 'provider_custom' },
    request_id: 'fixture-request-id'
  }),
  status: 504,
  message: timeoutMessage,
  providerType: 'provider_custom',
  requestId: 'fixture-request-id'
})
for (const message of [
  '',
  'unexpected failure',
  'database timeout',
  'MCP timeout',
  'timeout reading /path/to/secret',
  'Service temporarily overloaded',
  'Error: Upstream idle timeout exceeded',
  'Upstream idle timeout exceeded: /path/to/secret',
  'upstream idle timeout exceeded',
  ' Upstream idle timeout exceeded',
  'Upstream idle timeout exceeded ',
  'Upstream idle timeout exceeded\n'
]) {
  add(`generic:${JSON.stringify(message)}`, Object.assign(new Error(message), markers))
}
add('TypeError', Object.assign(new TypeError('private type detail'), markers))
add('empty-object', {})
for (const code of ['ETIMEDOUT', 'ECONNRESET', 20, 23])
  add(`unsupported-code-${code}`, { ...markers, name: 'Error', code })
add('network-category', { ...markers, providerErrorCategory: 'network' })
const quotaMessage = '套餐「Cherry Plus」额度已耗尽或不足以完成本次请求，建议 29天7小时后重试。'
cases.push({
  id: 'provider-quota-429',
  origin: 'APICallError + serializeError',
  input: () =>
    serializeError(
      new APICallError({
        message: quotaMessage,
        url: 'http://fixture.invalid',
        requestBodyValues: {},
        statusCode: 429,
        responseBody: JSON.stringify({ error: { code: 'QUOTA_EXHAUSTED', type: 'quota_error', message: quotaMessage } })
      })
    ),
  status: 429,
  message: quotaMessage,
  quota: true
})
add('nested-timeout-only', { message: 'ordinary failure', cause: { name: 'TimeoutError', message: phrases[0] } })
for (const [id, value] of Object.entries({
  undefined,
  null: null,
  number: 42,
  boolean: true,
  string: phrases[0],
  function: () => undefined
}))
  add(`raw-${id}`, value, 500, genericMessage, true)
add(
  'internal-provenance-collision',
  Object.assign(new Error('MARKER_PRIVATE_MESSAGE'), markers, { name: 'TimeoutError' }),
  504,
  timeoutMessage
)
add(
  'zero-original-status',
  { status: 0, name: 'TimeoutError', message: 'Zero status preserved' },
  0,
  'Zero status preserved',
  true
)

// Independent protocol expectations also catch changes to dialect vocabulary and terminal event structure.
const vocabulary: Record<number, { anthropic: string; openai: string; code: string; google: string }> = {
  0: {
    anthropic: 'invalid_request_error',
    openai: 'invalid_request_error',
    code: 'bad_request',
    google: 'INVALID_ARGUMENT'
  },
  400: {
    anthropic: 'invalid_request_error',
    openai: 'invalid_request_error',
    code: 'bad_request',
    google: 'INVALID_ARGUMENT'
  },
  401: {
    anthropic: 'authentication_error',
    openai: 'authentication_error',
    code: 'invalid_api_key',
    google: 'UNAUTHENTICATED'
  },
  429: {
    anthropic: 'rate_limit_error',
    openai: 'rate_limit_error',
    code: 'rate_limit_exceeded',
    google: 'RESOURCE_EXHAUSTED'
  },
  500: { anthropic: 'api_error', openai: 'server_error', code: 'internal_error', google: 'INTERNAL' },
  502: { anthropic: 'api_error', openai: 'server_error', code: 'internal_error', google: 'INTERNAL' },
  503: { anthropic: 'api_error', openai: 'server_error', code: 'internal_error', google: 'UNAVAILABLE' },
  504: { anthropic: 'api_error', openai: 'server_error', code: 'internal_error', google: 'DEADLINE_EXCEEDED' }
}
function expectedBody(format: OutputFormat, c: Case, sse = false) {
  const v = vocabulary[c.status]
  if (format === 'anthropic')
    return {
      type: 'error',
      error: {
        type: c.providerType ?? v.anthropic,
        message: c.message,
        ...(c.requestId ? { requestId: c.requestId } : {})
      }
    }
  if (format === 'gemini') return { error: { code: c.status, message: c.message, status: v.google } }
  const openai = c.quota ? { type: 'insufficient_quota', code: 'insufficient_quota' } : { type: v.openai, code: v.code }
  if (format === 'openai-responses' && sse) return { type: 'error', code: openai.code, message: c.message }
  return { error: { message: c.message, ...openai } }
}
function expectedFrame(format: OutputFormat, c: Case) {
  const event = format === 'anthropic' || format === 'openai-responses' ? 'event: error\n' : ''
  return `${event}data: ${JSON.stringify(expectedBody(format, c, true))}\n\n`
}
const prefix = 'data: {"text":"previously delivered synthetic content"}\n\n'
let active: { test: Case; format: OutputFormat; mode: Mode }
let releaseError: (() => void) | undefined
let server: Server
let baseUrl: string
const observations: Record<string, unknown>[] = []
function inputShape(input: unknown) {
  if (input === null || typeof input !== 'object') return { typeof: typeof input, value: String(input) }
  const fields = input as Record<string, unknown>
  return { ...fields, name: fields.name, message: fields.message, typeof: typeof input }
}

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No fixture port')
  return `http://127.0.0.1:${address.port}`
}
async function close(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
    server.closeAllConnections()
  })
}
async function fetchFailure(abort: boolean) {
  const upstream = createServer()
  const url = await listen(upstream)
  const execution = new AbortController()
  const cancellation = new AbortController()
  const source = new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.enqueue({ type: 'start', messageId: 'synthetic' })
      const pending = fetch(url, { signal: abort ? cancellation.signal : AbortSignal.timeout(40) })
      if (abort) setTimeout(() => cancellation.abort(), 40)
      void pending.catch((error: unknown) => controller.error(error))
    }
  })
  const wrapped = withIdleTimeout(source, execution, 2000)
  try {
    const result = await pipeStreamLoop(wrapped.stream, execution.signal, { onChunk: () => {} })
    expect(execution.signal.aborted).toBe(false)
    expect(result.threw).toBeDefined()
    expect(result.accumulationError).toBeUndefined()
    const serialized = serializeError(result.threw!.error)
    expect(serialized.name).toBe(abort ? 'AbortError' : 'TimeoutError')
    return serialized
  } finally {
    wrapped.idle.cleanup()
    await close(upstream)
  }
}
async function sdkSseFailure() {
  const fixture = await startMockChatServer()
  try {
    const provider = createOpenAICompatible({ name: 'gateway-fixture', baseURL: fixture.baseUrl })
    const result = streamText({
      model: provider.chatModel(fixture.modelId),
      prompt: 'Synthetic timeout fixture',
      maxRetries: 0
    })
    const captured: unknown[] = []
    const ui = result.toUIMessageStream({
      onError(error) {
        captured.push(error)
        return 'synthetic error'
      }
    })
    const drain = Array.fromAsync(ui)
    const request = await fixture.nextRequest()
    expect(request.body.stream).toBe(true)
    request.fail(phrases[0])
    await drain
    expect(captured).toHaveLength(1)
    const serialized = serializeError(captured[0])
    expect(serialized).toEqual({ name: null, message: phrases[0], stack: null })
    return serialized
  } finally {
    await fixture.close()
  }
}
async function providerFailure(status: number) {
  const upstream = createServer((_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `Provider fixture ${status}`, type: 'server_error' } }))
  })
  const url = await listen(upstream)
  try {
    const provider = createOpenAICompatible({ name: 'gateway-fixture', baseURL: `${url}/v1` })
    const error = await generateText({
      model: provider.chatModel('fixture'),
      prompt: 'Synthetic provider failure',
      maxRetries: 0
    }).catch((error: unknown) => error)
    expect(APICallError.isInstance(error)).toBe(true)
    const serialized = serializeError(error)
    expect(serialized.statusCode).toBe(status)
    expect(serialized.message).toBe(`Provider fixture ${status}`)
    return serialized
  } finally {
    await close(upstream)
  }
}

async function anthropicNonMessageFailure() {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"hello":"not a message"}')
  })
  const url = await listen(upstream)
  try {
    const anthropic = createAnthropic({ name: 'gateway-fixture', baseURL: `${url}/v1`, apiKey: 'fixture' })
    const error = await generateText({
      model: anthropic('fixture'),
      prompt: 'Synthetic non-message fixture',
      maxRetries: 0
    }).catch((error: unknown) => error)
    expect(APICallError.isInstance(error)).toBe(true)
    expect((error as APICallError).statusCode).toBe(200)
    expect((error as APICallError).message).toBe('Invalid JSON response')
    const serialized = serializeError(error)
    expect(serialized.statusCode).toBe(200)
    expect(serialized.message).toBe(
      'Type validation failed: unexpected data structure. Check the provider endpoint and model.'
    )
    return serialized
  } finally {
    await close(upstream)
  }
}

beforeAll(async () => {
  expect(isDev).toBe(false)
  const providerFetch = vi.fn<typeof fetch>()
  const google = createGoogleGenerativeAI({ apiKey: 'fixture', fetch: providerFetch })
  let argumentError: unknown
  try {
    await generateText({
      model: google('gemini-3-pro-preview'),
      prompt: 'fixture',
      maxRetries: 0,
      providerOptions: { google: { thinkingConfig: { thinkingLevel: 'fixture-invalid-level' } } }
    })
  } catch (error) {
    argumentError = error
  }
  expect(InvalidArgumentError.isInstance(argumentError)).toBe(true)
  expect(TypeValidationError.isInstance((argumentError as Error).cause)).toBe(true)
  expect(providerFetch).not.toHaveBeenCalled()
  realInputs.set('google-options-raw', argumentError)
  realInputs.set('google-options-serialized', serializeError(argumentError))
  realInputs.set('fetch-timeout', await fetchFailure(false))
  realInputs.set('fetch-abort', await fetchFailure(true))
  realInputs.set('sdk-sse', await sdkSseFailure())
  realInputs.set('sdk-anthropic-200-non-message', await anthropicNonMessageFailure())
  for (const status of [401, 429, 500, 503]) realInputs.set(`provider-${status}`, await providerFailure(status))
  expect(serializeError(Object.assign(new Error('ordinary failure'), { code: 'ABORT_ERR' }))).not.toHaveProperty('code')
  const app = new Elysia({ adapter: node() }).error({ DATA_API: DataApiError }).onError(gatewayErrorHandler)
  app.post('/v1/messages', () => ({ ok: true }), { body: MessagesBodySchema })
  app.post('/v1/messages/count_tokens', () => ({ input_tokens: 42 }), { body: CountTokensBodySchema })
  for (const path of [...dialects.map((d) => d.path), '/v1/models', '/v1/mcps/test/mcp']) {
    app.get(path, async (ctx) => {
      const { test, format, mode } = active
      if (mode !== 'after-commit') {
        const error = await test.input()
        // Explicit boundary invocation avoids Elysia's null-throw limitation, with its real context/status.
        if (test.boundary)
          return gatewayErrorHandler({ ...ctx, code: 'UNKNOWN', error } as Parameters<typeof gatewayErrorHandler>[0])
        throw error
      }
      let alive = true
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const listener = new SseListener(
            (data) => controller.enqueue(new TextEncoder().encode(data)),
            () => {
              alive = false
              controller.close()
            },
            () => alive,
            { formatChunk: () => prefix, formatError: (error) => buildStreamErrorFrame(format, error) }
          )
          listener.onChunk({ type: 'text-delta', id: 'synthetic', delta: 'previously delivered synthetic content' })
          releaseError = () => {
            void Promise.resolve(test.input()).then((error) =>
              listener.onError({ status: 'error', error: error as SerializedError })
            )
          }
        }
      })
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    })
  }
  await new Promise<void>((resolve, reject) => {
    app.listen({ port: 0, hostname: '127.0.0.1', gracefulShutdown: false }, (info) => {
      const handle = info as unknown as { raw: { node: { server: Server }; ready(): Promise<unknown> } }
      server = handle.raw.node.server
      void handle.raw.ready().then(() => {
        const address = server.address()
        if (!address || typeof address === 'string') return reject(new Error('No gateway port'))
        baseUrl = `http://127.0.0.1:${address.port}`
        resolve()
      }, reject)
    })
  })
}, 20_000)

afterAll(async () => {
  try {
    if (server) await close(server)
  } finally {
    const dir = process.env.GATEWAY_EVIDENCE_DIR
    if (dir) {
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'observations.json'), JSON.stringify(observations, null, 2))
    }
  }
})

it.each(['/v1/messages', '/v1/messages/count_tokens'])(
  '%s validation exposes only the indexed issue over HTTP',
  async (path) => {
    const sentinel = 'PRIVATE_NEIGHBOURING_MESSAGE_CONTENT'
    const messages = [...Array.from({ length: 178 }, () => ({ role: 'user', content: sentinel })), { role: 'user' }]
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'anthropic:claude', messages, stream: true }),
      signal: AbortSignal.timeout(5000)
    })
    expect(response.status).toBe(400)
    expect(response.headers.get('content-type')).toContain('application/json')
    const body = await response.json()
    expect(body).toEqual({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'messages.178.content: content is required and must be a string or an array of content blocks'
      }
    })
    expect(body.error.message).not.toContain(sentinel)
  }
)

describe('gateway generation errors over real Elysia/node sockets', () => {
  for (const dialect of dialects) {
    for (const mode of ['non-streaming', 'before-commit', 'after-commit'] as const) {
      for (const test of cases) {
        if (test.status === 0 && mode !== 'after-commit') continue
        it(`${dialect.format} / ${mode} / ${test.id}`, async () => {
          active = { test, format: dialect.format, mode }
          releaseError = undefined
          const started = performance.now()
          const observation: Record<string, unknown> = {
            case: test.id,
            origin: test.origin,
            inputShape: inputShape(await test.input()),
            path: dialect.path,
            mode,
            commitment: mode === 'after-commit' ? 'HTTP 200 committed' : 'pending',
            outcome: 'failed'
          }
          observations.push(observation)
          try {
            const response = await fetch(`${baseUrl}${dialect.path}?stream=${mode !== 'non-streaming'}`, {
              signal: AbortSignal.timeout(5000)
            })
            observation.httpStatus = response.status
            let body: string
            if (mode === 'after-commit') {
              const reader = response.body!.getReader()
              const first = await reader.read()
              const delivered = new TextDecoder().decode(first.value)
              expect(delivered).toBe(prefix)
              expect(releaseError).toBeDefined()
              releaseError!()
              body = delivered
              for (;;) {
                const next = await reader.read()
                if (next.done) break
                body += new TextDecoder().decode(next.value)
              }
              observation.body = body
              expect(response.status).toBe(200)
              expect(response.headers.get('content-type')).toContain('text/event-stream')
              expect(body).toBe(prefix + expectedFrame(dialect.format, test))
              expect(body).not.toContain('[DONE]')
            } else {
              body = await response.text()
              observation.body = body
              expect(response.status).toBe(test.status)
              expect(response.headers.get('content-type')).toContain('application/json')
              expect(JSON.parse(body)).toEqual(expectedBody(dialect.format, test))
              expect(body).not.toContain('data: ')
              if (test.status === 502) {
                const lengths =
                  test.id === 'sdk-anthropic-200-non-message'
                    ? { anthropic: 147, openai: 159, 'openai-responses': 159, gemini: 144 }
                    : { anthropic: test.providerType ? 107 : 95, openai: 107, 'openai-responses': 107, gemini: 92 }
                expect(Buffer.byteLength(body, 'utf8')).toBe(lengths[dialect.format])
              }
            }
            for (const marker of [...Object.values(markers), 'MARKER_PRIVATE_MESSAGE', 'sk-private-fixture'])
              expect(body).not.toContain(marker)
            observation.outcome = 'passed'
          } finally {
            observation.elapsedMs = performance.now() - started
          }
        })
      }
    }
  }
  for (const path of ['/v1/models', '/v1/mcps/test/mcp']) {
    it(`preserves REST/MCP vocabulary at ${path}`, async () => {
      const test = cases.find((c) => c.id === 'fetch-timeout')!
      active = { test, format: 'anthropic', mode: 'non-streaming' }
      const started = performance.now()
      const observation: Record<string, unknown> = {
        case: 'REST/MCP timeout control',
        origin: test.origin,
        inputShape: inputShape(await test.input()),
        path,
        mode: 'non-streaming',
        commitment: 'pending',
        outcome: 'failed'
      }
      observations.push(observation)
      try {
        const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(5000) })
        const body = await response.text()
        Object.assign(observation, { httpStatus: response.status, body })
        expect(response.status).toBe(500)
        expect(JSON.parse(body)).toEqual(
          path === '/v1/models'
            ? { error: { code: 'INTERNAL_SERVER_ERROR', message: genericMessage } }
            : { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }
        )
        observation.outcome = 'passed'
      } finally {
        observation.elapsedMs = performance.now() - started
      }
    })
  }
})

it('preserves development-only messages separately from production non-disclosure', async () => {
  const previous = process.env.NODE_ENV
  vi.resetModules()
  vi.stubEnv('NODE_ENV', 'development')
  try {
    const { buildStreamErrorFrame: developmentFrame } = await import('../errors')
    expect(developmentFrame('openai', new Error('Synthetic development detail'))).toBe(
      'data: {"error":{"message":"Synthetic development detail","type":"server_error","code":"internal_error"}}\n\n'
    )
    expect(
      developmentFrame('openai', Object.assign(new Error('MARKER_PRIVATE_MESSAGE'), { name: 'TimeoutError' }))
    ).toContain(timeoutMessage)
  } finally {
    vi.stubEnv('NODE_ENV', previous)
    vi.resetModules()
  }
})

it.each([
  ['openai', '/v1/chat/completions'],
  ['openai-responses', '/v1/responses'],
  ['anthropic', '/v1/messages'],
  ['gemini', '/v1beta/models/fixture:generateContent']
] as const)('preserves context overflow evidence for %s across HTTP and SSE', async (format, path) => {
  const { fauxAssistantMessage, isContextOverflow } = await import('@earendil-works/pi-ai')
  const cases = [
    { message: 'The request cannot be processed.', code: 'context_length_exceeded', overflow: true },
    {
      message: `${'x'.repeat(600)} maximum context length is 100 tokens`,
      code: 'invalid_request_error',
      overflow: true
    },
    { message: 'Invalid context window parameter', code: 'invalid_request_error', overflow: false }
  ]
  for (const sample of cases) {
    const providerError = new APICallError({
      message: sample.message,
      url: 'http://fixture.invalid',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message: sample.message, code: sample.code } })
    })
    const test: Case = {
      id: 'overflow',
      origin: 'provider',
      input: () => serializeError(providerError),
      status: 400,
      message: sample.message
    }
    for (const mode of ['before-commit', 'after-commit'] as const) {
      active = { test, format, mode }
      releaseError = undefined
      const response = await fetch(`${baseUrl}${path}?stream=true`, { signal: AbortSignal.timeout(5000) })
      let body: string
      if (mode === 'after-commit') {
        const reader = response.body!.getReader()
        const first = await reader.read()
        releaseError!()
        body = new TextDecoder().decode(first.value)
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          body += new TextDecoder().decode(part.value)
        }
        expect(response.status).toBe(200)
      } else {
        expect(response.status).toBe(400)
        body = await response.text()
      }
      const message = fauxAssistantMessage('', { stopReason: 'error', errorMessage: body })
      expect(isContextOverflow(message), `${format} ${mode} ${sample.message.slice(0, 40)}`).toBe(sample.overflow)
      if (sample.overflow && (format === 'openai' || format === 'openai-responses'))
        expect(body).toContain('"code":"context_length_exceeded"')
      expect(body).not.toContain('fixture.invalid')
    }
  }
})

it('keeps the original message for OpenAI and public Anthropic errors', () => {
  const message = "This model's maximum context length is 1048576 tokens."
  const upstream = new APICallError({
    message,
    url: 'https://private.invalid',
    requestBodyValues: {},
    statusCode: 400,
    responseBody: JSON.stringify({ error: { message, code: 'context_length_exceeded' } })
  })
  const serialized = serializeError(upstream)
  expect(
    JSON.parse(buildStreamErrorFrame('openai', internalGatewayError(upstream, serialized)).slice(6)).error.message
  ).toBe(message)
  expect(buildStreamErrorFrame('anthropic', serialized)).not.toContain('Prompt is too long:')
})

it.each(dialects)('preserves internal provider details in $format errors', async ({ format, path }) => {
  const upstream = new APICallError({
    message: 'Provider rejected the request',
    url: 'https://private.invalid',
    requestBodyValues: { secret: 'request-secret' },
    statusCode: 429,
    responseHeaders: { 'retry-after': '37', authorization: 'private-token' },
    responseBody: JSON.stringify({
      error: { message: 'Provider rejected the request', type: 'vendor_error', code: 'vendor_code', param: 'mode' },
      request_id: 'upstream-id'
    })
  })
  const test: Case = {
    id: 'internal-provider',
    origin: 'provider',
    input: () => internalGatewayError(upstream, serializeError(upstream)),
    status: 429,
    message: upstream.message
  }
  for (const mode of ['before-commit', 'after-commit'] as const) {
    active = { test, format, mode }
    releaseError = undefined
    const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(5000) })
    let body: string
    if (mode === 'after-commit') {
      const reader = response.body!.getReader()
      const first = await reader.read()
      releaseError!()
      body = new TextDecoder().decode(first.value)
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        body += new TextDecoder().decode(part.value)
      }
      expect(response.status).toBe(200)
    } else {
      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe('37')
      expect(response.headers.has('authorization')).toBe(false)
      body = await response.text()
    }
    expect(body).toContain('Provider rejected the request')
    expect(body).toContain('vendor_code')
    expect(body).toContain('vendor_error')
    expect(body).toContain('upstream-id')
    expect(body).not.toContain('request-secret')
    expect(body).not.toContain('private-token')
  }
})

it.each([
  {
    message: "This model's maximum context length is 1048576 tokens.",
    code: 'invalid_request_error',
    status: 400,
    overflow: true
  },
  // Claude Code reads `N tokens > M` to size the overflow; without it, it reports an uncompactable exchange.
  {
    message:
      "This model's maximum context length is 32768 tokens. However, your messages resulted in 41234 tokens. Please reduce the length of the messages.",
    code: 'context_length_exceeded',
    status: 400,
    overflow: true,
    counts: '41234 tokens > 32768 maximum'
  },
  {
    message:
      "This model's maximum context length is 32768 tokens. However, you requested 45000 tokens (40904 in the messages, 4096 in the completion). Please reduce the length of the messages or completion.",
    code: 'invalid_request_error',
    status: 400,
    overflow: true,
    counts: '45000 tokens > 32768 maximum'
  },
  {
    message:
      "This model's maximum context length is 8192 tokens. However, your prompt contains at least 9000 input tokens, which exceeds this limit even without any output tokens. Please reduce the length of the input prompt.",
    code: 'invalid_request_error',
    status: 400,
    overflow: true,
    counts: '9000 tokens > 8192 maximum'
  },
  {
    message: "This model's maximum context length is 1,048,576 tokens. However, you requested 1,065,651 tokens.",
    code: 'invalid_request_error',
    status: 400,
    overflow: true,
    counts: '1065651 tokens > 1048576 maximum'
  },
  // A character count is not a token count, so it must not be reported as one.
  {
    message:
      "This model's maximum context length is 8192 tokens. However, your prompt contains 50000 characters (more than 40000 characters, which is the upper bound for 8192 input tokens). Please reduce the length of the input prompt.",
    code: 'invalid_request_error',
    status: 400,
    overflow: true
  },
  // Input fits; only the output budget overflows, so there is no truthful `N > M` to report.
  {
    message:
      "This model's maximum context length is 196608 tokens and your request has 175808 input tokens (21333 > 196608 - 175808).",
    code: 'invalid_request_error',
    status: 400,
    overflow: true
  },
  {
    message: 'request (41234 tokens) exceeds the available context size (32768 tokens), try increasing it',
    code: 'exceed_context_size_error',
    status: 400,
    overflow: true,
    counts: '41234 tokens > 32768 maximum'
  },
  {
    message: "The input (586107 tokens) is longer than the model's context length (262144 tokens).",
    code: 'invalid_request_error',
    status: 400,
    overflow: true,
    counts: '586107 tokens > 262144 maximum'
  },
  { message: 'The request cannot be processed.', code: 'context_length_exceeded', status: 400, overflow: true },
  {
    message: 'prompt is too long: 100 tokens > 90 maximum',
    code: 'invalid_request_error',
    status: 400,
    overflow: false
  },
  {
    message: 'The maximum context length parameter is invalid.',
    code: 'invalid_parameter',
    status: 400,
    overflow: false
  },
  { message: 'The temperature parameter is invalid.', code: 'invalid_parameter', status: 400, overflow: false },
  { message: 'Too many tokens; retry later.', code: 'rate_limit_exceeded', status: 429, overflow: false }
])('adapts authenticated Anthropic overflow errors without losing provider details: $message', async (sample) => {
  const upstream = new APICallError({
    message: sample.message,
    url: 'https://private.invalid',
    requestBodyValues: { secret: 'request-secret' },
    statusCode: sample.status,
    responseBody: JSON.stringify({
      error: { message: sample.message, type: 'invalid_request_error', code: sample.code, param: 'messages' },
      request_id: 'provider-request-id'
    })
  })
  const test: Case = {
    id: 'internal-overflow',
    origin: 'provider',
    input: () => internalGatewayError(upstream, serializeError(upstream)),
    status: sample.status,
    message: sample.message
  }
  for (const mode of ['before-commit', 'after-commit'] as const) {
    active = { test, format: 'anthropic', mode }
    releaseError = undefined
    const response = await fetch(`${baseUrl}/v1/messages`, { signal: AbortSignal.timeout(5000) })
    let content: string
    if (mode === 'after-commit') {
      const reader = response.body!.getReader()
      const first = await reader.read()
      releaseError!()
      content = new TextDecoder().decode(first.value)
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        content += new TextDecoder().decode(part.value)
      }
      expect(response.status).toBe(200)
    } else {
      expect(response.status).toBe(sample.status)
      content = await response.text()
    }
    const frame =
      mode === 'after-commit'
        ? content
            .split('\n')
            .findLast((line) => line.startsWith('data: '))!
            .slice(6)
        : content
    const result = JSON.parse(frame)
    const prefix = 'counts' in sample ? `Prompt is too long: ${sample.counts}. ` : 'Prompt is too long: '
    expect(result.error.message).toBe(sample.overflow ? `${prefix}${sample.message}` : sample.message)
    expect(result.error).toMatchObject({ type: 'invalid_request_error', code: sample.code, param: 'messages' })
    expect(result.request_id).toBe('provider-request-id')
    expect(content).not.toContain('request-secret')
  }
})

it('retains a plain upstream error and transport cause for an internal runtime', () => {
  const cause = Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' })
  const upstream = new APICallError({
    message: 'Provider request failed',
    url: 'https://private.invalid',
    requestBodyValues: { secret: 'request-secret' },
    responseBody: 'Provider is unavailable',
    cause
  })
  const frame = buildStreamErrorFrame('openai', internalGatewayError(upstream, serializeError(upstream)))
  expect(frame).toContain('Provider is unavailable')
  expect(frame).toContain('ECONNRESET')
  expect(frame).toContain('Connection reset')
  expect(frame).not.toContain('request-secret')
})

it('preserves trusted internal validation details while classifying the request error', () => {
  const original = realInputs.get('google-options-raw')
  const error = internalGatewayError(original, serializeError(original))
  const frame = JSON.parse(buildStreamErrorFrame('openai', error).slice(6))
  expect(frame.error).toMatchObject({
    type: 'invalid_request_error',
    code: 'bad_request',
    message: 'invalid google provider options',
    cause: { name: 'AI_TypeValidationError' }
  })
})

describe('statusless context-overflow classification (#24258)', () => {
  const overflowText = 'Your input exceeds the context window of this model.'

  it.each([
    {
      id: 'provider-error-text',
      input: () => serializeError(normalizeProviderError(overflowText)),
      expectedMessage: `context_length_exceeded: ${overflowText}`
    },
    {
      id: 'serialized-error',
      input: () => serializeError(normalizeProviderError({ message: overflowText })),
      expectedMessage: `context_length_exceeded: ${overflowText}`
    },
    {
      id: 'statusless-apicall-error',
      input: () =>
        serializeError(
          new APICallError({
            message: overflowText,
            url: 'https://private.invalid',
            requestBodyValues: { secret: 'MARKER_REQUEST' }
          })
        ),
      expectedMessage: `context_length_exceeded: ${overflowText}`
    },
    {
      id: 'code-only-overflow',
      input: () =>
        serializeError(
          normalizeProviderError({
            ...markers,
            type: 'error',
            error: { code: 'context_length_exceeded', message: 'The request cannot be processed.' }
          })
        ),
      expectedMessage: 'context_length_exceeded: The request cannot be processed.'
    },
    {
      id: 'code-only-responses-400-overflow',
      input: () =>
        serializeError(
          normalizeProviderError({
            ...markers,
            status: 400,
            code: 'context_length_exceeded',
            message: 'The request cannot be processed.'
          })
        ),
      expectedMessage: 'context_length_exceeded: The request cannot be processed.'
    },
    {
      id: 'redacts-secret-in-overflow',
      input: () => serializeError(normalizeProviderError(`${overflowText} Authorization: Bearer sk-private-fixture`)),
      expectedMessage: `context_length_exceeded: ${overflowText} Authorization: "<redacted>"`
    },
    {
      id: 'redacts-bare-token-in-overflow',
      input: () => serializeError(normalizeProviderError(`${overflowText} sk-ant-api03-fixture0123456789abcdef012345`)),
      expectedMessage: `context_length_exceeded: ${overflowText} <redacted>`
    },
    {
      id: 'redacts-bare-token-in-http-400-overflow',
      input: () =>
        serializeError(
          normalizeProviderError({ status: 400, message: `${overflowText} sk-ant-api03-fixture0123456789abcdef012345` })
        ),
      expectedMessage: `context_length_exceeded: ${overflowText} <redacted>`
    },
    {
      id: 'drops-json-container-in-overflow',
      input: () => serializeError(normalizeProviderError(`${overflowText} {"prompt":"MARKER_PRIVATE_MESSAGE"}`)),
      expectedMessage: 'context_length_exceeded: Context length exceeded'
    }
  ])('maps public statusless overflow ($id) to HTTP 400 across all dialects and stream boundaries', async (sample) => {
    for (const dialect of dialects) {
      for (const mode of ['non-streaming', 'before-commit', 'after-commit'] as const) {
        const test: Case = {
          id: `statusless-overflow-${sample.id}`,
          origin: 'statusless overflow fixture',
          input: sample.input,
          status: 400,
          message: sample.expectedMessage
        }
        active = { test, format: dialect.format, mode }
        releaseError = undefined
        const response = await fetch(`${baseUrl}${dialect.path}`, { signal: AbortSignal.timeout(5000) })
        let content: string
        if (mode === 'after-commit') {
          const reader = response.body!.getReader()
          const first = await reader.read()
          releaseError!()
          content = new TextDecoder().decode(first.value)
          for (;;) {
            const part = await reader.read()
            if (part.done) break
            content += new TextDecoder().decode(part.value)
          }
          expect(response.status).toBe(200)
        } else {
          expect(response.status).toBe(400)
          content = await response.text()
        }
        const rawPayload =
          mode === 'after-commit'
            ? content
                .split('\n')
                .findLast((line) => line.startsWith('data: '))!
                .slice(6)
            : content
        const body = JSON.parse(rawPayload)
        if (dialect.format === 'anthropic') {
          expect(body).toEqual({
            type: 'error',
            error: { type: 'invalid_request_error', message: sample.expectedMessage }
          })
        } else if (dialect.format === 'openai') {
          expect(body).toEqual({
            error: {
              type: 'invalid_request_error',
              code: 'context_length_exceeded',
              message: sample.expectedMessage
            }
          })
        } else if (dialect.format === 'openai-responses') {
          expect(body).toEqual(
            mode === 'after-commit'
              ? { type: 'error', code: 'context_length_exceeded', message: sample.expectedMessage }
              : {
                  error: {
                    type: 'invalid_request_error',
                    code: 'context_length_exceeded',
                    message: sample.expectedMessage
                  }
                }
          )
        } else {
          expect(body).toEqual({
            error: { code: 400, status: 'INVALID_ARGUMENT', message: sample.expectedMessage }
          })
        }
        expect(content).not.toMatch(/MARKER_|sk-private-fixture|sk-ant-api03/)
      }
    }
  })

  it.each([
    ['TypeError', () => Object.assign(new TypeError(overflowText), markers)],
    ['local-error', () => Object.assign(new Error(overflowText), markers, { errorSource: 'local' })],
    [
      'rate-limit-too-many-tokens',
      () => ({ ...markers, code: 'rate_limit_exceeded', message: 'Too many tokens; retry later.' })
    ],
    ['invalid-parameter-mentioning-context', () => new Error('The maximum context length parameter is invalid.')]
  ])(
    'keeps non-overflow or local statusless errors (%s) on HTTP 500 without leaking text',
    async (_label, makeError) => {
      active = {
        test: { id: 'statusless-guard', origin: 'guard', input: makeError, status: 500, message: genericMessage },
        format: 'anthropic',
        mode: 'non-streaming'
      }
      const response = await fetch(`${baseUrl}/v1/messages`, { signal: AbortSignal.timeout(5000) })
      expect(response.status).toBe(500)
      const body = await response.json()
      expect(body.error.type).toBe('api_error')
      if (!isDev) {
        expect(body.error.message).toBe(genericMessage)
      }
    }
  )

  it('shapes statusless internal runtime overflows for Claude Code compaction and OpenAI/Pi clients', () => {
    const plainOverflow = normalizeProviderError({ message: overflowText })
    const anthropicErr = objectGatewayError(plainOverflow, serializeError(plainOverflow), 'anthropic') as Error & {
      status?: number
      error?: { type: string; error: { type: string; message: string } }
    }
    expect(anthropicErr.status).toBe(400)
    expect(anthropicErr.message).toBe(`Prompt is too long: ${overflowText}`)
    expect(anthropicErr.error).toEqual({
      type: 'error',
      error: { type: 'invalid_request_error', message: `Prompt is too long: ${overflowText}` }
    })

    const countedOverflow = normalizeProviderError({
      message: "This model's maximum context length is 128000 tokens. However, you requested 140000 tokens."
    })
    const countedErr = objectGatewayError(countedOverflow, serializeError(countedOverflow), 'anthropic') as Error & {
      status?: number
    }
    expect(countedErr.status).toBe(400)
    expect(countedErr.message).toBe(
      "Prompt is too long: 140000 tokens > 128000 maximum. This model's maximum context length is 128000 tokens. However, you requested 140000 tokens."
    )

    const openaiErr = objectGatewayError(plainOverflow, serializeError(plainOverflow), 'openai') as Error & {
      status?: number
      error?: { error: { type: string; code: string; message: string } }
    }
    expect(openaiErr.status).toBe(400)
    expect(openaiErr.error).toEqual({
      error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: overflowText }
    })
  })
})

describe.each([
  [400, 'Invalid request'],
  [403, 'Access denied'],
  [429, 'Rate limit exceeded']
])('opaque upstream %i provider failure', (statusCode, expected) => {
  it.each(['openai', 'openai-responses'] as const)('keeps a client-error message in the %s stream frame', (format) => {
    const frame = buildStreamErrorFrame(format, {
      name: 'AI_APICallError',
      // serializeError drops the opaque `NNN null` text, so the gateway sees an empty message with the status.
      message: null,
      statusCode,
      responseBody: 'null',
      isRetryable: false
    })
    expect(frame).toContain(expected)
    expect(frame).not.toContain('Internal server error')
  })
})

describe('upstream proxy 413', () => {
  const proxyMessage =
    'Upstream proxy rejected the request (HTTP 413 Request Entity Too Large): the request body exceeded the proxy size limit.'
  const html = '<html><h1>413 Request Entity Too Large</h1><hr>Angie</html>'
  const json = '{"type":"error","error":{"type":"request_too_large","message":"Provider limit"}}'

  function apiError(overrides: Partial<ConstructorParameters<typeof APICallError>[0]> = {}) {
    return new APICallError({
      message: 'Request Entity Too Large',
      url: 'https://private.invalid',
      requestBodyValues: {},
      statusCode: 413,
      ...overrides
    })
  }

  function retain(error: unknown) {
    return internalGatewayError(error, serializeError(error))
  }

  async function request(error: SerializedError, format: OutputFormat = 'anthropic', mode: Mode = 'before-commit') {
    active = {
      test: { id: 'proxy-413', origin: 'provider', input: () => error, status: 413, message: error.message ?? '' },
      format,
      mode
    }
    releaseError = undefined
    const path = dialects.find((dialect) => dialect.format === format)!.path
    const response = await fetch(baseUrl + path, { signal: AbortSignal.timeout(5000) })
    if (mode !== 'after-commit') return { status: response.status, payload: await response.json() }

    const reader = response.body!.getReader()
    const first = await reader.read()
    releaseError!()
    const decoder = new TextDecoder()
    let content = decoder.decode(first.value, { stream: true })
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      content += decoder.decode(part.value, { stream: true })
    }
    expect(content).toContain('event: error\n')
    const frame = content.split('\n').findLast((line) => line.startsWith('data: '))!
    return { status: response.status, payload: JSON.parse(frame.slice(6)) }
  }

  it.each([
    ['proxy HTML', { responseBody: html, responseHeaders: { 'content-type': 'text/html' } }],
    [
      'HTTP/2 HTML with no status text',
      { message: '', responseBody: html, responseHeaders: { 'content-type': 'text/html; charset=utf-8' } }
    ],
    ['HTML mislabeled as JSON', { responseBody: html, responseHeaders: { 'content-type': 'application/json' } }],
    ['plain text', { responseBody: '413 Payload Too Large' }],
    [
      'blank body with non-JSON content type',
      { responseBody: ' \n ', responseHeaders: { 'Content-Type': 'Text/HTML; charset=utf-8' } }
    ]
  ] as const)('adapts an internal Anthropic HTTP rejection with %s', async (_label, options) => {
    const error = retain(apiError(options))
    expect(error).toMatchObject({ statusCode: 413, message: proxyMessage })
    const { status, payload } = await request(error)
    expect(status).toBe(400)
    expect(payload).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', message: proxyMessage }
    })
    expect(JSON.stringify(payload)).not.toContain(html)
  })

  it('adapts the Anthropic SSE error after committing HTTP 200', async () => {
    const error = retain(apiError({ responseBody: html }))
    const { status, payload } = await request(error, 'anthropic', 'after-commit')
    expect(status).toBe(200)
    expect(payload).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', message: proxyMessage }
    })
    expect(JSON.stringify(payload)).not.toContain(html)
  })

  it.each(['anthropic', 'openai', 'gemini'] as const)('retains 413 for %s object transport', (format) => {
    const error = apiError({ responseBody: html })
    expect(objectGatewayError(error, serializeError(error), format)).toMatchObject({
      status: 413,
      message: proxyMessage,
      error: { error: { message: proxyMessage, ...(format === 'anthropic' && { type: 'request_too_large' }) } }
    })
  })

  it.each(['openai', 'gemini'] as const)('retains 413 for internal %s HTTP', async (format) => {
    const { status, payload } = await request(retain(apiError({ responseBody: html })), format)
    expect(status).toBe(413)
    expect(payload.error.message).toBe(proxyMessage)
    expect(JSON.stringify(payload)).not.toContain(html)
  })

  it('retains the public Anthropic HTTP and SSE error envelope', async () => {
    const error = serializeError(apiError({ responseBody: html }))
    const expected = {
      type: 'error',
      error: { type: 'request_too_large', message: error.message }
    }
    expect(await request(error)).toEqual({ status: 413, payload: expected })
    expect(await request(error, 'anthropic', 'after-commit')).toEqual({ status: 200, payload: expected })
  })

  it.each([
    ['JSON object', { responseBody: json, responseHeaders: { 'content-type': 'text/html' } }, 'Provider limit'],
    ['JSON object with data', { responseBody: json, data: {} }, 'Provider limit'],
    ['JSON array', { responseBody: '[]' }, 'Request Entity Too Large'],
    ['JSON string', { responseBody: '"text"' }, 'Request Entity Too Large'],
    ['JSON null', { responseBody: 'null' }, 'Request Entity Too Large'],
    ['JSON number', { responseBody: '413' }, 'Request Entity Too Large'],
    [
      'HTML with structured data',
      { responseBody: html, data: { message: 'Structured provider message' } },
      'Structured provider message'
    ],
    ['HTML with null data', { responseBody: html, data: null }, html],
    ['HTML with string data', { responseBody: html, data: 'provider data' }, html],
    ['status only', {}, 'Request Entity Too Large'],
    [
      'empty body with JSON content type',
      { responseBody: '', responseHeaders: { 'content-type': 'application/json' } },
      'Request Entity Too Large'
    ],
    [
      'empty body with a JSON suffix content type',
      { responseBody: '', responseHeaders: { 'CONTENT-TYPE': ' Application/Problem+JSON ; charset=utf-8' } },
      'Request Entity Too Large'
    ],
    ['HTTP 502 HTML', { statusCode: 502, responseBody: html }, html],
    ['HTTP 400 HTML', { statusCode: 400, responseBody: html }, html]
  ] as const)('preserves the internal Anthropic rejection for %s', async (_label, options, message) => {
    const upstream = apiError(options)
    const error = retain(upstream)
    const status = upstream.statusCode
    const type = status === 413 ? 'request_too_large' : status === 502 ? 'api_error' : 'invalid_request_error'
    const expected = { error: { type, message } }
    const http = await request(error)
    expect(http.status).toBe(status)
    expect(http.payload).toMatchObject(expected)
    const sse = await request(error, 'anthropic', 'after-commit')
    expect(sse.status).toBe(200)
    expect(sse.payload).toMatchObject(expected)
  })

  it('requires a genuine AI SDK API error before adapting a 413', async () => {
    const fallback: SerializedError = { name: 'Error', message: 'Upstream limit', stack: null, statusCode: 413 }
    const error = internalGatewayError({ statusCode: 413, responseBody: html }, fallback)
    expect(await request(error)).toEqual({
      status: 413,
      payload: { type: 'error', error: { type: 'request_too_large', message: fallback.message } }
    })
  })
})

describe('upstream gateway 403', () => {
  const html = '<html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1><hr>Gateway/v2</body></html>'
  const largeBody = { messages: [{ role: 'user', content: 'a'.repeat(1024 * 1024) }] }

  function apiError(overrides: Partial<ConstructorParameters<typeof APICallError>[0]> = {}) {
    return new APICallError({
      message: 'Forbidden',
      url: 'https://private.invalid',
      requestBodyValues: {},
      statusCode: 403,
      ...overrides
    })
  }

  async function request(error: SerializedError, format: OutputFormat = 'anthropic') {
    active = {
      test: { id: 'gateway-403', origin: 'provider', input: () => error, status: 403, message: error.message ?? '' },
      format,
      mode: 'before-commit'
    }
    releaseError = undefined
    const path = dialects.find((dialect) => dialect.format === format)!.path
    const response = await fetch(baseUrl + path, { signal: AbortSignal.timeout(5000) })
    return { status: response.status, payload: await response.json() }
  }

  it.each([
    ['HTML', { responseBody: html, responseHeaders: { 'content-type': 'text/html' } }, PROXY_403_ERROR_MESSAGE],
    [
      'HTML mislabeled as JSON',
      { responseBody: html, responseHeaders: { 'content-type': 'application/json' } },
      PROXY_403_ERROR_MESSAGE
    ],
    [
      'blank body with non-JSON content type',
      { responseBody: ' ', responseHeaders: { 'Content-Type': 'text/html; charset=utf-8' } },
      PROXY_403_ERROR_MESSAGE
    ],
    [
      'HTML after a large request',
      { responseBody: html, requestBodyValues: largeBody },
      PROXY_403_LARGE_REQUEST_ERROR_MESSAGE
    ]
  ] as const)('reports %s as a gateway rejection, not an authentication failure', async (_label, options, message) => {
    const upstream = apiError(options)
    for (const error of [internalGatewayError(upstream, serializeError(upstream)), serializeError(upstream)]) {
      const { status, payload } = await request(error)
      expect(status).toBe(403)
      expect(payload).toMatchObject({ type: 'error', error: { type: 'permission_error', message } })
      expect(JSON.stringify(payload)).not.toContain('<h1>')
      const frame = buildStreamErrorFrame('anthropic', error)
      expect(JSON.parse(frame.split('data: ')[1])).toMatchObject({ error: { type: 'permission_error', message } })
    }
  })

  it.each(['openai', 'gemini'] as const)('replaces the HTML page for %s without changing its type', async (format) => {
    const upstream = apiError({ responseBody: html })
    const { status, payload } = await request(internalGatewayError(upstream, serializeError(upstream)), format)
    expect(status).toBe(403)
    expect(payload.error).toMatchObject({
      message: PROXY_403_ERROR_MESSAGE,
      ...(format === 'openai' ? { type: 'forbidden_error', code: 'forbidden' } : { status: 'PERMISSION_DENIED' })
    })
  })

  it('keeps the text of a plain-text rejection without calling it an authentication failure', async () => {
    const upstream = apiError({
      responseBody: 'RBAC: access denied',
      responseHeaders: { 'content-type': 'text/plain' }
    })
    const { status, payload } = await request(internalGatewayError(upstream, serializeError(upstream)))
    expect(status).toBe(403)
    expect(payload.error).toMatchObject({ type: 'permission_error', message: 'RBAC: access denied' })
  })

  it.each([
    [403, { message: '当前模型暂时不可用，请稍后重试或切换其他模型。' }, 'permission_error'],
    [403, { message: 'AMD denied access to this model.' }, 'permission_error'],
    [403, { error: { type: 'permission_error', message: 'Model access denied' } }, 'permission_error'],
    [403, { error: { type: 'authentication_error', message: 'Invalid credentials' } }, 'authentication_error'],
    [401, { error: { message: 'Invalid credentials' } }, 'authentication_error']
  ] as const)('maps upstream JSON %s %j to Anthropic %s', async (statusCode, body, type) => {
    const upstream = createServer((_req, res) => {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    })
    const url = await listen(upstream)
    try {
      const provider = createOpenAICompatible({ name: 'gateway-fixture', baseURL: `${url}/v1` })
      const error = await generateText({
        model: provider.chatModel('fixture'),
        prompt: 'Synthetic model access rejection',
        maxRetries: 0
      }).catch((error: unknown) => error)
      expect(APICallError.isInstance(error)).toBe(true)
      const retained = internalGatewayError(error, serializeError(error))
      const message = 'error' in body ? body.error.message : body.message
      const expected = { type: 'error', error: { type, message } }
      expect(await request(retained)).toMatchObject({ status: statusCode, payload: expected })
      expect(JSON.parse(buildStreamErrorFrame('anthropic', retained).split('data: ')[1])).toMatchObject(expected)
      expect(objectGatewayError(error, serializeError(error), 'anthropic')).toMatchObject({
        status: statusCode,
        message,
        error: expected
      })
    } finally {
      await close(upstream)
    }
  })

  it.each([
    ['without a type', '{"error":{"message":"Key has no access"}}', 'permission_error'],
    ['with its own type', '{"error":{"type":"permission_denied","message":"Key has no access"}}', 'permission_denied']
  ])('preserves a provider JSON 403 %s even after a large request', async (_label, responseBody, type) => {
    const upstream = apiError({
      responseBody,
      requestBodyValues: largeBody,
      responseHeaders: { 'content-type': 'text/html' }
    })
    const { status, payload } = await request(internalGatewayError(upstream, serializeError(upstream)))
    expect(status).toBe(403)
    expect(payload.error).toMatchObject({ type, message: 'Key has no access' })
  })
})

describe('TypeValidationError carrying a provider error object (#27974)', () => {
  const timeoutText =
    'We were unable to start processing your request within the 900-second timeout limit. Please try again later.'
  const zodCause = Object.assign(
    new Error(
      '[{"code":"invalid_union","note":"No matching discriminator","discriminator":"type","options":["message_start","content_block_start","content_block_delta","content_block_stop","error","message_delta","message_stop","ping"],"path":["type"]}]'
    ),
    { name: 'ZodError' }
  )

  it('surfaces the provider error message without ZodError cause when an Anthropic stream emits an untyped error object', () => {
    const validation = new TypeValidationError({
      value: { error: { message: timeoutText } },
      cause: zodCause
    })
    const retained = internalGatewayError(validation, serializeError(validation))
    const frame = JSON.parse(buildStreamErrorFrame('anthropic', retained).split('\ndata: ')[1])
    expect(frame).toEqual({
      type: 'error',
      error: {
        type: 'api_error',
        message: timeoutText
      }
    })
    expect(JSON.stringify(frame)).not.toContain('ZodError')
    expect(JSON.stringify(frame)).not.toContain('Type validation failed')
  })

  it('preserves explicit HTTP status and error type from an untyped provider error object while redacting bare keys', () => {
    const bareKey = 'sk-ant-api03-secretvalue1234567890'
    const validation = new TypeValidationError({
      value: {
        error: {
          type: 'rate_limit_error',
          code: 'rate_limit_exceeded',
          status: 429,
          message: `Too many requests for ${bareKey}`
        }
      },
      cause: zodCause
    })
    const err = objectGatewayError(validation, serializeError(validation), 'anthropic') as Error & {
      status?: number
      error?: { type: string; error: { type: string; message: string } }
    }
    expect(err.status).toBe(429)
    expect(err.error).toEqual({
      type: 'error',
      error: {
        type: 'rate_limit_error',
        code: 'rate_limit_exceeded',
        message: 'Too many requests for <redacted>'
      }
    })
    expect(JSON.stringify(err.error)).not.toContain(bareKey)
  })
})

describe('InvalidResponseDataError upstream classification (#12397)', () => {
  it('maps statusless AI_InvalidResponseDataError to 502 with a safe public message and preserves details internally', () => {
    const rawError = new InvalidResponseDataError({
      data: { secret: 'MARKER_PRIVATE_MESSAGE' },
      message: "Expected 'function.name' to be a string."
    })
    const serialized = serializeError(rawError)

    // Public frame (without internalGatewayError details) gets 502-level safe message without leaking data.
    const publicFrame = JSON.parse(buildStreamErrorFrame('openai', serialized).split('data: ')[1])
    expect(publicFrame).toEqual({
      error: {
        message: 'Upstream provider returned malformed response data',
        type: 'server_error',
        code: 'internal_error'
      }
    })
    expect(JSON.stringify(publicFrame)).not.toContain('MARKER_PRIVATE_MESSAGE')

    // Authenticated internal runtime (piDurable) receives 502 status with the upstream diagnostic message.
    const internalErr = objectGatewayError(rawError, serialized, 'openai') as Error & {
      status?: number
      error?: { error: { message: string; type: string; code: string } }
    }
    expect(internalErr.status).toBe(502)
    expect(internalErr.error).toEqual({
      error: {
        message: "Expected 'function.name' to be a string.",
        type: 'server_error',
        code: 'internal_error'
      }
    })
  })
})
