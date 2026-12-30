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
    const init = fetchMock.mock.calls[0]![1]!
    expect(init.body).toBeInstanceOf(Uint8Array)
    const form = await new Response(init.body, { headers: init.headers }).formData()
    expect(form.get('chunking_strategy')).toBe('auto')
    expect(form.has('prompt')).toBe(false)
    const file = form.get('file') as File
    expect(file.type).toBe('audio/wav')
    expect(file.name).toBe('speech.wav')
    expect(file.size).toBe(31 * 32000)
  })

  it('builds multipart upload bytes without relying on binary Blob construction', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ text: 'portable' }))
    const OriginalBlob = globalThis.Blob
    const audio = new Uint8Array([0x52, 0x49, 0x46, 0x46])
    class NoBinaryBlob extends OriginalBlob {
      constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
        if (parts?.some((part) => part instanceof Uint8Array || ArrayBuffer.isView(part))) {
          throw new Error('Binary Blob is unavailable in this runtime')
        }
        super(parts, options)
      }
    }
    vi.stubGlobal('Blob', NoBinaryBlob)
    let result: Awaited<ReturnType<ReturnType<typeof createOpenAiSttBatchAdapter>['transcribe']>>
    try {
      const adapter = createOpenAiSttBatchAdapter(
        { apiKey: 'test', headers: { 'content-type': 'application/json' } },
        { fetch: fetchMock }
      )
      result = await adapter.transcribe({
        audio,
        filename: 'clip"\r\n.wav',
        mimeType: 'audio/wav\r\nX-Injected: 1',
        language: 'en',
        prompt: 'hello'
      })
    } finally {
      vi.stubGlobal('Blob', OriginalBlob)
    }

    expect(result).toEqual({ text: 'portable' })
    const init = fetchMock.mock.calls[0]![1]!
    expect(init.body).toBeInstanceOf(Uint8Array)
    const form = await new Response(init.body, { headers: init.headers }).formData()
    expect(form.get('language')).toBe('en')
    expect(form.get('prompt')).toBe('hello')
    const file = form.get('file') as File
    expect(file.name).toBe('clip___.wav')
    expect(file.type).toBe('audio/wav')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(audio)
  })

  it('supports OpenAI batch multipart JSON and text/plain responses while rejecting malformed JSON', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ text: '  hello world  ', language: 'en', duration: 1.5 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
      .mockResolvedValueOnce(
        new Response('123\n', {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        })
      )
      .mockResolvedValueOnce(
        new Response('null', {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
      .mockResolvedValueOnce(
        new Response('{not-json', {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
      .mockResolvedValueOnce(
        new Response('<html>error</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' }
        })
      )

    const adapter = createOpenAiSttBatchAdapter({ apiKey: 'sk-test' }, { fetch: fetchMock })
    const jsonResult = await adapter.transcribe({
      audio: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav'
    })
    expect(jsonResult).toEqual({ text: 'hello world', language: 'en', durationSeconds: 1.5 })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.openai.com/v1/audio/transcriptions',
      expect.objectContaining({ redirect: 'error' })
    )

    const plainResult = await adapter.transcribe({
      audio: new Uint8Array([4, 5, 6]),
      mimeType: 'audio/wav'
    })
    expect(plainResult).toEqual({ text: '123' })

    await expect(adapter.transcribe({ audio: new Uint8Array([1]), mimeType: 'audio/wav' })).rejects.toMatchObject({
      code: 'protocol'
    })
    await expect(adapter.transcribe({ audio: new Uint8Array([1]), mimeType: 'audio/wav' })).rejects.toMatchObject({
      code: 'protocol'
    })
    await expect(adapter.transcribe({ audio: new Uint8Array([1]), mimeType: 'audio/wav' })).rejects.toMatchObject({
      code: 'protocol'
    })
  })
})
