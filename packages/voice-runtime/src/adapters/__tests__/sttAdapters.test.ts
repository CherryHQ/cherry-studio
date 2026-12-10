import { createOpenAiSttBatchAdapter } from '../index'

describe('STT adapters', () => {
  it('requests automatic chunking for long diarized recordings without sending unsupported prompts', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ text: 'hello' }))
    const adapter = createOpenAiSttBatchAdapter({ apiKey: 'test' }, { fetch: fetchMock })
    await adapter.transcribe({
      model: 'gpt-4o-transcribe-diarize',
      audio: new Uint8Array(31 * 32000),
      mimeType: 'audio/wav',
      prompt: 'ignored'
    })
    const form = fetchMock.mock.calls[0]![1]!.body as FormData
    expect(form.get('chunking_strategy')).toBe('auto')
    expect(form.has('prompt')).toBe(false)
  })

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
