import type { FetchFunction } from '@ai-sdk/provider-utils'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { withSseKeepaliveFilter } from '../../utils/sseKeepaliveFilter'
import { applyHttpTrace } from '../httpTraceFetch'
import { beginProviderExchangeAttempt, finishProviderExchangeAttempt, readFailedHttpTrace } from '../httpTracePayloads'

afterEach(() => {
  MockMainPreferenceServiceUtils.resetMocks()
  vi.unstubAllGlobals()
})

describe('applyHttpTrace', () => {
  it.each([
    [true, 'data: 你好\n\n', 'data: 你好\n\n'],
    [true, 'data: : keepalive\n\n', ': <omitted keepalive>\n'],
    [true, 'data: cancelled\n\n', null],
    [false, 'data: OK\n\n', 'data: OK\n\n']
  ] as const)('captures SSE for developer mode %s and input %j', async (enabled, input, output) => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.developer_mode.enabled', enabled)
    const exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    const attempt = beginProviderExchangeAttempt('topic', 'message', 1)
    const length = String(Buffer.byteLength(input))
    const headers = {
      'content-type': 'text/event-stream',
      'content-length': length,
      'content-encoding': 'identity',
      'x-test-header': 'ok',
      'set-cookie': 'private'
    }
    const settings = { fetch: withSseKeepaliveFilter(async () => new Response(input, { headers })) }
    try {
      applyHttpTrace(settings, { topicId: 'topic', attempt, tracer: provider.getTracer('test') })
      const response = await settings.fetch('https://provider.test/chat')
      if (output === null) await response.body!.cancel()
      else expect(await response.text()).toBe(output)
      const attributes = exporter.getFinishedSpans()[0].attributes
      if (!enabled) {
        expect(attributes['http.response.headers']).toBeUndefined()
        expect(attributes.outputs).toBeUndefined()
        return
      }
      expect(attributes.outputs).toBe(output ?? undefined)
      const captured = JSON.parse(String(attributes['http.response.headers']))
      expect(captured).toMatchObject({ 'x-test-header': 'ok', 'set-cookie': '<redacted>' })
      expect(captured['content-length']).toBe(input === output ? length : undefined)
      expect(captured['content-encoding']).toBe(input === output ? 'identity' : undefined)
    } finally {
      finishProviderExchangeAttempt(attempt, false)
      await provider.shutdown()
    }
  })

  it('retains the developer HTTP details of a successful turn after clearing the incident payload', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.developer_mode.enabled', true)
    const exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    const attempt = beginProviderExchangeAttempt('dev-topic', 'message', 1)
    const settings: { fetch: FetchFunction } = {
      fetch: async () => new Response('response preview', { headers: { 'Content-Type': 'text/plain' } })
    }
    try {
      applyHttpTrace(settings, { topicId: 'dev-topic', attempt, tracer: provider.getTracer('test') })
      const response = await settings.fetch('https://provider.test/chat', {
        method: 'POST',
        body: '{"message":"request preview"}',
        headers: { Authorization: 'Bearer private' }
      })
      expect(await response.text()).toBe('response preview')
      finishProviderExchangeAttempt(attempt, false)
      expect(readFailedHttpTrace('dev-topic', 'message', attempt.reference)).toBeUndefined()
      expect(exporter.getFinishedSpans()[0]?.attributes).toMatchObject({
        'http.url': 'https://provider.test/chat',
        'http.request.headers': expect.stringContaining('<redacted>'),
        'http.response.headers': expect.stringContaining('text/plain'),
        inputs: '{"message":"request preview"}',
        outputs: 'response preview'
      })
    } finally {
      await provider.shutdown()
    }
  })

  it.each([false, true])(
    'records the chat topic with developer mode enabled, using global fetch when needed: %s',
    async (custom) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.developer_mode.enabled', true)
      const exporter = new InMemorySpanExporter()
      const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
      const fetch: FetchFunction = async () => new Response(null, { status: 204 })
      vi.stubGlobal('fetch', fetch)
      const settings: { fetch?: FetchFunction } = custom ? { fetch } : {}
      try {
        applyHttpTrace(settings, { topicId: 'topic-1', modelName: 'model-1', tracer: provider.getTracer('test') })
        expect((await settings.fetch!('https://provider.test/chat')).status).toBe(204)
        const spans = exporter.getFinishedSpans()
        expect(spans).toHaveLength(1)
        expect(spans[0].attributes['trace.topicId']).toBe('topic-1')
        expect(spans[0].attributes['trace.modelName']).toBe('model-1')
      } finally {
        await provider.shutdown()
      }
    }
  )
})
