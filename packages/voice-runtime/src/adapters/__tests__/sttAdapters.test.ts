import { createOpenAiSttBatchAdapter } from '../index'

describe('STT adapters', () => {
  it('supports OpenAI batch multipart JSON and text/plain fallback', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ text: '  hello world  ', language: 'en', duration: 1.5 }), {
          status: 200
        })
      )
      .mockResolvedValueOnce(new Response('plain text fallback\n', { status: 200 }))

    const adapter = createOpenAiSttBatchAdapter({ apiKey: 'sk-test' }, { fetch: fetchMock })
    const jsonResult = await adapter.transcribe({
      audio: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav'
    })
    expect(jsonResult).toEqual({ text: 'hello world', language: 'en', durationSeconds: 1.5 })

    const plainResult = await adapter.transcribe({
      audio: new Uint8Array([4, 5, 6]),
      mimeType: 'audio/wav'
    })
    expect(plainResult).toEqual({ text: 'plain text fallback' })
  })
})
