import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'

import { trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { JSONParseError, type UIMessageChunk } from 'ai'
import { net } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'

import {
  beginProviderExchangeAttempt,
  clearHttpTracePayloads,
  finishProviderExchangeAttempt,
  readFailedHttpTrace,
  type ProviderExchangeAttempt
} from '@main/ai/observability/httpTracePayloads'
import { Agent } from '@main/ai/runtime/aiSdk/Agent'
import { buildAgentParams } from '@main/ai/runtime/aiSdk/params/buildAgentParams'
import { pipeStreamLoop } from '@main/ai/streamManager/pipeStreamLoop'
import { serializeError } from '@main/ai/utils/serializeError'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { resolveProviderAiSdkConfig } from '../config'

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { resolveApiKey: () => ({ value: 'fixture-key', apiKeySelection: { attribution: 'unknown' } }) }
}))

const localRequire = createRequire(import.meta.url)
const versions = {
  node: process.version,
  ai: localRequire('ai/package.json').version,
  compatible: localRequire('@ai-sdk/openai-compatible/package.json').version,
  openai: localRequire('@ai-sdk/openai/package.json').version,
  providerUtils: localRequire('@ai-sdk/provider-utils/package.json').version,
  parser: createRequire(localRequire.resolve('@ai-sdk/provider-utils'))('eventsource-parser/package.json').version
}
const timing = 'data: {"type":"sub2api.timing","delta":""}\n\n'
const bare = ': keepalive\n\n'
const wrapped = 'data: : keepalive\n\n'
const wrappedCr = 'data: : keepalive\r\r'
const stopCr = 'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\r\r'
const compact = 'data:: keepalive\n\n'
const done = 'data: [DONE]\n\n'
const stop = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
function delta(content: string) {
  return 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] }) + '\n\n'
}
const first = delta('O')
const second = delta('K')

afterEach(() => {
  clearHttpTracePayloads()
  vi.mocked(net.fetch).mockReset()
})

async function run(
  fixture: string,
  writes: string[],
  attempt?: ProviderExchangeAttempt,
  headers?: Record<string, string>
) {
  const requests: unknown[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ method: req.method, path: req.url, stream: JSON.parse(body).stream })
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', ...headers })
    for (const write of writes) res.write(write)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing HTTP address')
    vi.mocked(net.fetch).mockImplementation(globalThis.fetch)
    const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    const provider = makeProvider({
      id: 'fixture',
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { baseUrl: 'http://127.0.0.1:' + address.port + '/v1' } }
    })
    const model = makeModel({ id: 'fixture::test', providerId: provider.id, apiModelId: 'test' })
    const config = attempt
      ? (
          await buildAgentParams({
            provider,
            model,
            signal: undefined,
            providerExchangeAttempt: attempt,
            request: {
              conversation: { id: 'conversation', topicId: attempt.topicId },
              messageId: attempt.messageId,
              contextOwner: 'caller',
              disableTools: true,
              system: ''
            }
          })
        ).sdkConfig
      : (await resolveProviderAiSdkConfig(provider, model)).config
    const agent = new Agent({ ...config, modelId: 'test', messageId: 'assistant' })
    const signal = new AbortController().signal
    const chunks: UIMessageChunk[] = []
    const result = await pipeStreamLoop(
      agent.stream([{ id: 'user', role: 'user', parts: [{ type: 'text', text: 'hi' }] }], signal),
      signal,
      {
        onChunk(chunk) {
          chunks.push(chunk)
        }
      }
    )
    const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta)
    const text = result.finalMessage?.parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('')
    const finish = chunks.find((c) => c.type === 'finish')
    const error = result.threw?.error
    const serialized = error ? serializeError(error) : undefined
    const reasonCode = serialized ? toExecutionFailure(serialized, model.id).failure.reasonCode : undefined
    console.info(
      JSON.stringify({
        versions,
        fixture,
        requests,
        deltas,
        text: text ?? null,
        finishReason: finish?.finishReason ?? null,
        error: { name: serialized?.name ?? null, text: JSONParseError.isInstance(error) ? error.text : null },
        category: serialized?.providerErrorCategory ?? null,
        reasonCode: reasonCode ?? null
      })
    )
    expect(requests).toEqual([{ method: 'POST', path: '/v1/chat/completions', stream: true }])
    return { ...result, deltas, text, finish, error, serialized, reasonCode }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

it.each([
  ['sub2api timing', [delta('Hello'), timing, delta(' world')], ['Hello', ' world']],
  ['bare', [bare, first, bare, second], ['O', 'K']],
  ['wrapped', [wrapped, first, wrapped, second], ['O', 'K']],
  ['mixed', [bare, first, wrapped, second], ['O', 'K']],
  ['compact', [compact, first, compact, second], ['O', 'K']],
  ['split CRLF and literal', ['data: : keep', 'alive\r', '\n\r', '\n', delta('你好 : keepalive')], ['你好 : keepalive']]
] as const)('completes %s', async (name, frames, expected) => {
  const result = await run(name, [...frames, stop, done])
  expect(result.threw).toBeUndefined()
  expect(result.streamErrorText).toBeUndefined()
  expect(result.accumulationError).toBeUndefined()
  expect(result.deltas).toEqual(expected)
  expect(result.text).toBe(expected.join(''))
  expect(result.finish?.finishReason).toBe('stop')
  if (name !== 'split CRLF and literal') expect(JSON.stringify(result.finalMessage?.parts)).not.toContain(': keepalive')
})

it.each([
  ['bare only', [bare]],
  ['wrapped only', [wrapped]],
  ['wrapped only (CR)', [wrappedCr]],
  ['wrapped and DONE', [wrapped, done]],
  ['DONE only', [done]]
] as const)('rejects %s', async (name, frames) => {
  const result = await run(name, [...frames])
  expect(result.error).toMatchObject({
    name: 'MissingFinishReasonError',
    message: 'Response stream ended without a finish reason.'
  })
  expect(result.finish).toBeUndefined()
})

it.each([
  ['{broken', ''],
  ['not-json', ''],
  [': error', ''],
  ['keepalive', ''],
  [':keepalive', ''],
  [': KEEPALIVE', ''],
  [': keep-alive', ''],
  [': keep alive', ''],
  [' : keepalive', ''],
  [': keepalive ', ''],
  [': keepalive\n' + first.trimEnd(), ''],
  ['{broken', 'O']
])('preserves parse failure for %j after "%s"', async (payload, partial) => {
  const result = await run(partial + ': ' + payload, [partial ? first : '', 'data: ' + payload + '\n\n', stop, done])
  expect(result.error).toMatchObject({ name: 'AI_JSONParseError', text: payload.replace('\ndata: ', '\n') })
  expect(result.serialized).toMatchObject({
    providerErrorCategory: 'parse',
    message: 'Invalid JSON data. Retry or check the provider endpoint and model.'
  })
  expect(JSON.stringify(result.serialized)).not.toContain(payload)
  expect(result.reasonCode).toBe('parse')
  expect(result.finish).toBeUndefined()
  if (partial) expect(result.text).toBe(partial)
})

it('dispatches a CR finish before a terminal heartbeat without DONE', async () => {
  const result = await run('CR finish', [stopCr, wrappedCr])
  expect(result.threw).toBeUndefined()
  expect(result.text).toBe('OK')
  expect(result.finish?.finishReason).toBe('stop')
})

it('reports malformed CR data after stop before a terminal heartbeat without DONE', async () => {
  const result = await run('CR malformed', [stopCr, 'data: {broken\r\r', wrappedCr])
  expect(result.error).toMatchObject({ name: 'AI_JSONParseError', text: '{broken' })
  expect(result.serialized?.providerErrorCategory).toBe('parse')
  expect(result.reasonCode).toBe('parse')
  expect(result.finish).toBeUndefined()
})

it.each([
  ['timing only', timing, { status: 'complete', body: ': <omitted sub2api.timing>\n' }],
  ['empty', '', { status: 'complete' }],
  ['bare', bare, { status: 'complete', body: bare }],
  ['wrapped', wrapped, { status: 'complete', body: ': <omitted keepalive>\n' }]
] as const)('records a distinct failed HTTP trace for %s SSE', async (name, body, expected) => {
  const attempt = beginProviderExchangeAttempt('topic', 'assistant', 'execution')
  const result = await run(name + ' trace', [body], attempt)
  expect(result.error).toMatchObject({ name: 'MissingFinishReasonError' })
  finishProviderExchangeAttempt(attempt, true)
  const trace = readFailedHttpTrace(attempt.topicId, attempt.messageId, attempt.reference)
  expect(trace?.spans.map((span) => span.response)).toStrictEqual([expected])
})

it.each([
  [
    'CR keepalive before error',
    'data: {"choices":[]}\r\r' +
      wrappedCr +
      'event: error\r' +
      'data: {"error":{"message":"failed","access_token":"TOKENVALUE_ABC123"}}\r\r' +
      'data: [DONE]\r\r',
    'data: {"choices":[]}\n\n: <omitted keepalive>\nevent: error\ndata: {"error":{"message":"failed","access_token":"<redacted>"}}\n\ndata: [DONE]\n\n'
  ],
  [
    'CR leading keepalive before error',
    wrappedCr +
      'event: error\r' +
      'data: {"error":{"message":"failed","access_token":"TOKENVALUE_ABC123"}}\r\r' +
      'data: [DONE]\r\r',
    ': <omitted keepalive>\nevent: error\ndata: {"error":{"message":"failed","access_token":"<redacted>"}}\n\ndata: [DONE]\n\n'
  ],
  [
    'CR keepalive before multiline error',
    wrappedCr +
      'data: {"error":{"message":"failed","access_token":\r' +
      'data: "TOKENVALUE_ABC123"\r' +
      'data: }}\r\r' +
      'data: [DONE]\r\r',
    ': <omitted keepalive>\n' +
      'data: {"error":{"message":"failed","access_token":"<redacted>"}}\n\n' +
      'data: [DONE]\n\n'
  ],
  [
    'CR keepalive before error with an unprefixed sensitive continuation',
    wrappedCr +
      'data: {"error":{"message":"failed",\r' +
      '  "access_token":"TOKENVALUE_ABC123",\r' +
      'data: "code":400}}\r\r' +
      'data: [DONE]\r\r',
    ': <omitted keepalive>\n' + 'data: <omitted incomplete or non-JSON event>\n\n' + 'data: [DONE]\n\n'
  ]
] as const)('redacts failed HTTP traces for %s', async (name, body, expectedBody) => {
  const attempt = beginProviderExchangeAttempt('topic', 'assistant', 'execution')
  const result = await run(name, [body], attempt)
  expect(result.error).toMatchObject({ message: 'failed' })
  expect(result.finish).toBeUndefined()
  finishProviderExchangeAttempt(attempt, true)
  const trace = readFailedHttpTrace(attempt.topicId, attempt.messageId, attempt.reference)
  expect(trace?.spans).toHaveLength(1)
  expect(trace?.spans[0]?.response.body).toBe(expectedBody)
})

it.each(['', wrapped])('traces fixed-length SSE with prefix %j', async (prefix) => {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  const tracer = vi.spyOn(trace, 'getTracer').mockReturnValue(provider.getTracer('test'))
  MockMainPreferenceServiceUtils.setPreferenceValue('app.developer_mode.enabled', true)
  const attempt = beginProviderExchangeAttempt('topic', 'assistant', 'execution')
  const frames = [prefix, first, second, stop, done]
  const length = String(Buffer.byteLength(frames.join('')))
  try {
    const result = await run('fixed-length', frames, attempt, { 'Content-Length': length, 'X-Test-Header': 'ok' })
    expect(result.text).toBe('OK')
    expect(result.finish?.finishReason).toBe('stop')
    const span = exporter.getFinishedSpans().find((item) => item.name === 'http.request')
    const headers = JSON.parse(String(span?.attributes['http.response.headers']))
    expect(headers['x-test-header']).toBe('ok')
    expect(headers['content-length']).toBe(prefix ? undefined : length)
  } finally {
    finishProviderExchangeAttempt(attempt, false)
    MockMainPreferenceServiceUtils.resetMocks()
    tracer.mockRestore()
    await provider.shutdown()
  }
})
