import { setupAiPipeline } from '@test-helpers/ai'
import { describe, expect, it } from 'vitest'

describe('setupAiPipeline harness', () => {
  const ai = setupAiPipeline({ wireTap: true })

  it('runs real HTTP requests through resolveProviderAiSdkConfig -> Agent -> pipeStreamLoop and captures wire traffic', async () => {
    ai.onResponses('harness-smoke', [
      { type: 'response.created', response: { id: 'resp_smoke' } },
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Harness OK' },
      { type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 2 } } }
    ])

    const run = await ai.stream({ modelId: 'harness-smoke', prompt: 'ping' })

    expect(run.error).toBeUndefined()
    expect(run.threw).toBeUndefined()
    expect(run.text).toBe('Harness OK')
    expect(run.stats).toMatchObject({ inputTokens: 3, outputTokens: 2 })
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0]).toMatchObject({
      method: 'POST',
      path: '/v1/responses',
      status: 200,
      body: { model: 'harness-smoke', stream: true }
    })
  })

  it('isolates fixtures and wire requests across tests', async () => {
    expect(ai.wireRequests).toHaveLength(0)
    expect(ai.requests).toHaveLength(0)

    ai.onRawSse(
      'harness-raw',
      [
        'event: response.created\ndata: {"response":{"id":"resp_raw"}}\n\n',
        'event: response.output_text.delta\ndata: {"item_id":"msg_1","delta":"Raw OK"}\n\n',
        'event: response.completed\ndata: {"response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n'
      ].join('')
    )

    const run = await ai.stream({ modelId: 'harness-raw', raw: true })
    expect(run.error).toBeUndefined()
    expect(run.text).toBe('Raw OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0]?.path).toBe('/raw/v1/responses')
  })
})
