import { mkdir, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { node } from '@elysia/node'
import { APICallError, streamText } from 'ai'
import { Elysia } from 'elysia'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { serializeError } from '@main/ai/utils/serializeError'

import { buildStreamErrorFrame, gatewayErrorHandler, objectGatewayError, providerGatewayError } from '../errors'

const evidence: unknown[] = []
let baseUrl: string
let server: Server
let activeError: unknown
let internal = false
const dnsMessage = 'Upstream DNS resolution failed'
const dnsEnvelope = { error: { type: 'server_error', code: 'upstream_dns_error', message: dnsMessage } }

beforeAll(async () => {
  const app = new Elysia({ adapter: node() }).onError(gatewayErrorHandler)
  app.get('/v1/chat/completions', () => {
    throw providerGatewayError(activeError, serializeError(activeError), internal)
  })
  app.get('/v1/responses', () => {
    const error = providerGatewayError(activeError, serializeError(activeError), internal)
    return new Response(`data: {"delta":"hello"}\n\n${buildStreamErrorFrame('openai-responses', error)}`, {
      headers: { 'Content-Type': 'text/event-stream' }
    })
  })
  await new Promise<void>((resolve) => {
    app.listen({ port: 0, hostname: '127.0.0.1', gracefulShutdown: false }, (info) => {
      const handle = info as unknown as { raw: { node: { server: Server }; ready(): Promise<unknown> } }
      server = handle.raw.node.server
      void handle.raw.ready().then(() => {
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
        resolve()
      })
    })
  })
})

afterAll(async () => {
  if (server) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  if (process.env.GATEWAY_DNS_EVIDENCE_DIR) {
    await mkdir(process.env.GATEWAY_DNS_EVIDENCE_DIR, { recursive: true })
    await writeFile(`${process.env.GATEWAY_DNS_EVIDENCE_DIR}/http.json`, JSON.stringify(evidence, null, 2))
  }
})

function sdkFailure(cause: Error) {
  return new APICallError({
    message: 'fetch failed',
    url: 'https://PRIVATE_HOST/v1/chat/completions',
    requestBodyValues: { secret: 'PRIVATE_BODY' },
    cause
  })
}

for (const trusted of [false, true]) {
  for (const [label, error] of [
    ['chromium', new Error('net::ERR_NAME_NOT_RESOLVED')],
    ['sdk-chromium', sdkFailure(new Error('net::ERR_NAME_NOT_RESOLVED'))],
    ['node', sdkFailure(Object.assign(new Error('getaddrinfo ENOTFOUND PRIVATE_HOST'), { code: 'ENOTFOUND' }))],
    ['temporary', sdkFailure(Object.assign(new Error('getaddrinfo EAI_AGAIN PRIVATE_HOST'), { code: 'EAI_AGAIN' }))]
  ] as const) {
    it(`returns safe DNS HTTP and terminal SSE errors / ${label} / internal=${trusted}`, async () => {
      activeError = error
      internal = trusted
      const response = await fetch(`${baseUrl}/v1/chat/completions`)
      const body = await response.json()
      evidence.push({ label, internal, status: response.status, body })
      const stream = await fetch(`${baseUrl}/v1/responses`)
      const text = await stream.text()
      evidence.push({ label, internal, streamStatus: stream.status, text })
      expect(response.status).toBe(502)
      expect(body).toEqual(dnsEnvelope)
      expect(stream.status).toBe(200)
      expect(text).toBe(
        `data: {"delta":"hello"}\n\nevent: error\ndata: ${JSON.stringify({ type: 'error', code: 'upstream_dns_error', message: dnsMessage })}\n\n`
      )
      expect(text).not.toContain('PRIVATE_')
      for (const format of ['anthropic', 'gemini', 'openai'] as const) {
        const frame = buildStreamErrorFrame(format, providerGatewayError(error, serializeError(error), trusted))
        expect(frame).toContain(dnsMessage)
        expect(frame).not.toContain('PRIVATE_')
      }
    })
  }
}

it.each([
  ['provider-status', Object.assign(sdkFailure(new Error('net::ERR_NAME_NOT_RESOLVED')), { statusCode: 429 }), 429],
  ['ordinary-text', new Error('The model said net::ERR_NAME_NOT_RESOLVED in its answer'), 500],
  ['connection', Object.assign(new Error('connect ECONNREFUSED PRIVATE_HOST'), { code: 'ECONNREFUSED' }), 500],
  ['timeout', Object.assign(new Error('timeout'), { name: 'TimeoutError' }), 504],
  ['unknown', new Error('PRIVATE_HOST'), 500]
])('preserves %s classification', async (_label, error, status) => {
  activeError = error
  internal = false
  const response = await fetch(`${baseUrl}/v1/chat/completions`)
  const body = await response.json()
  expect(response.status).toBe(status)
  expect(body.error.code).not.toBe('upstream_dns_error')
})

it('classifies a Chromium error chunk when no original Error is available', () => {
  const fallback = { name: 'StreamError', message: 'net::ERR_NAME_NOT_RESOLVED', stack: null }
  const mapped = providerGatewayError(undefined, fallback, false)
  expect(mapped).toMatchObject({ statusCode: 502, code: 'upstream_dns_error', message: dnsMessage })
})

it('keeps a classified fallback and public details when internal is omitted', () => {
  const cause = sdkFailure(new Error('net::ERR_NAME_NOT_RESOLVED'))
  const fallback = { name: 'Error', message: 'classified', stack: null, statusCode: 429 }
  expect(providerGatewayError(cause, fallback)).toBe(fallback)
  const ordinary = sdkFailure(new Error('PRIVATE_CAUSE'))
  const serialized = serializeError(ordinary)
  expect(providerGatewayError(ordinary, serialized, undefined)).toBe(serialized)
})

it('preserves a known provider category instead of inferring DNS', () => {
  const upstream = sdkFailure(new Error('net::ERR_NAME_NOT_RESOLVED'))
  const fallback = { name: 'Error', message: 'Prompt too long', stack: null, providerErrorCategory: 'context_length' }
  expect(providerGatewayError(upstream, fallback)).toBe(fallback)
})

it('retains DNS classification for structured object callers', () => {
  const upstream = sdkFailure(new Error('net::ERR_NAME_NOT_RESOLVED'))
  const error = objectGatewayError(upstream, serializeError(upstream), 'openai')
  expect(error).toMatchObject({ status: 502, error: dnsEnvelope })
})

it('classifies a DNS exception from a real SDK streaming request before its first event', async () => {
  const injected = new Error('net::ERR_NAME_NOT_RESOLVED')
  const provider = createOpenAICompatible({
    name: 'dns-fixture',
    baseURL: 'https://PRIVATE_HOST/v1',
    fetch: async () => {
      throw injected
    }
  })
  let upstream: unknown
  const result = streamText({
    model: provider.chatModel('fixture'),
    prompt: 'Synthetic DNS regression',
    maxRetries: 0,
    onError: () => {}
  })
  for await (const chunk of result.toUIMessageStream({
    onError(error) {
      upstream = error
      return 'synthetic failure'
    }
  })) {
    void chunk
  }
  expect(upstream).toBe(injected)
  activeError = upstream
  internal = false
  const response = await fetch(`${baseUrl}/v1/chat/completions`)
  expect(response.status).toBe(502)
  expect(await response.json()).toEqual(dnsEnvelope)
})
