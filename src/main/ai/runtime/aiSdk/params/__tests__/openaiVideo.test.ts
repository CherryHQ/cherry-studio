import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { createOpenAI, openai, type OpenAIProviderSettings } from '@ai-sdk/openai'
import { generateText, streamText, tool, jsonSchema, type ModelMessage, wrapLanguageModel } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { openaiErrorHandler } from '../../../../../features/apiGateway/errors'
import { serializeError } from '../../../../utils/serializeError'
import { createOpenAIVideoMiddleware } from '../features/openaiVideo'

const video = readFileSync(resolve('scripts/e2e/regression/fixtures/media/sample-5s.mp4'))
const audio = readFileSync(resolve('scripts/e2e/regression/fixtures/media/sample.wav'))
const videoMessages: ModelMessage[] = [
  { role: 'user', content: [{ type: 'file', data: video, mediaType: 'video/mp4', filename: 'sample.mp4' }] }
]
const completion = () =>
  Response.json({
    id: 'resp_test',
    created_at: 0,
    model: 'gpt-6.3-astra',
    status: 'completed',
    output: [
      {
        type: 'message',
        id: 'msg_test',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Done', annotations: [] }]
      }
    ],
    usage: { input_tokens: 10, output_tokens: 1 }
  })

function setup(fetch: typeof globalThis.fetch) {
  const settings: OpenAIProviderSettings = {
    apiKey: 'test-key',
    baseURL: 'https://provider.example/v1/',
    fetch,
    headers: { 'x-provider': 'configured', 'content-type': 'application/json' }
  }
  return wrapLanguageModel({
    model: createOpenAI(settings).responses('gpt-6.3-astra'),
    middleware: createOpenAIVideoMiddleware(settings)
  })
}

const tools = { video_read: openai.tools.videoRead({ execution: 'server' }) }

describe('OpenAI native media wire contract', () => {
  it('rejects caller video_read functions before uploading', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    await expect(
      generateText({
        model: setup(fetch),
        messages: videoMessages,
        maxRetries: 0,
        tools: { video_read: tool({ inputSchema: jsonSchema({ type: 'object', properties: {} }) }) }
      })
    ).rejects.toThrow(/video_read.*conflict/i)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['audio/aac', 'audio/flac', 'audio/wav'])(
    'omits incompatible %s before the serving adapter serializes it',
    async (mediaType) => {
      let body: any
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        body = JSON.parse(init!.body as string)
        return completion()
      })
      await generateText({
        model: setup(fetch),
        maxRetries: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'file', mediaType, data: mediaType === 'audio/wav' ? Buffer.alloc(40 * 1024 * 1024) : audio },
              { type: 'text', text: 'Continue' }
            ]
          }
        ]
      })
      expect(body.input[0].content[0]).toMatchObject({
        type: 'input_text',
        text: expect.stringMatching(/audio.*omitted/)
      })
      expect(body.input[0].content[1]).toMatchObject({ type: 'input_text', text: 'Continue' })
      expect(fetch).toHaveBeenCalledTimes(1)
    }
  )

  it('sends the original WAV as native audio without uploading or transcribing it', async () => {
    let body: any
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      expect(String(url)).toBe('https://provider.example/v1/responses')
      body = JSON.parse(init!.body as string)
      return completion()
    })
    await generateText({
      model: setup(fetch),
      messages: [{ role: 'user', content: [{ type: 'file', data: audio, mediaType: 'audio/wav' }] }],
      maxRetries: 0
    })
    expect(body.input[0].content[0]).toMatchObject({
      type: 'input_audio',
      audio_url: `data:audio/wav;base64,${audio.toString('base64')}`
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('uploads video once, sends a server reference and tool, and leaves history bytes intact', async () => {
    const bodies: any[] = []
    let uploads = 0
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (String(url).endsWith('/files')) {
        uploads++
        expect(String(url)).toBe('https://provider.example/v1/files')
        const headers = new Headers(init!.headers)
        expect(headers.get('authorization')).toBe('Bearer test-key')
        expect(headers.get('x-provider')).toBe('configured')
        expect(headers.has('content-type')).toBe(false)
        const form = init!.body as FormData
        expect(form.get('purpose')).toBe('user_data')
        expect(form.get('expires_after[seconds]')).toBe('86400')
        expect(Buffer.from(await (form.get('file') as File).arrayBuffer())).toEqual(video)
        return Response.json({ id: 'file-video' })
      }
      bodies.push(JSON.parse(init!.body as string))
      return completion()
    })
    const model = setup(fetch)
    await generateText({ model, messages: videoMessages, tools, maxRetries: 0 })
    await generateText({ model, messages: videoMessages, tools, maxRetries: 0 })
    expect(uploads).toBe(1)
    for (const body of bodies) {
      expect(body.input[0].content[0]).toEqual({
        type: 'input_video_reference',
        execution: 'server',
        file_id: 'file-video'
      })
      expect(body.tools).toContainEqual({ type: 'video_read', execution: 'server' })
    }
    expect((videoMessages[0].content as any[])[0].data).toBe(video)
  })

  it('preserves hosted video tool results in streaming output and replay', async () => {
    const call = {
      type: 'video_read_call',
      id: 'vr_1',
      call_id: 'call_video',
      status: 'completed',
      execution: 'server',
      file_id: 'file-video',
      start_seconds: 0,
      end_seconds: 5,
      modalities: ['frames', 'audio'],
      frames: { fps: 1 }
    }
    const output = {
      type: 'video_read_call_output',
      id: 'vro_1',
      call_id: 'call_video',
      status: 'completed',
      execution: 'server',
      output: { frames: [{ timestamp_seconds: 1 }], audio: { start_seconds: 0 } }
    }
    const events = [
      { type: 'response.created', response: { id: 'resp_video', created_at: 0, model: 'gpt-6.3-astra' } },
      { type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.output_item.done', output_index: 1, item: output },
      {
        type: 'response.completed',
        response: { id: 'resp_video', status: 'completed', usage: { input_tokens: 10, output_tokens: 1 } }
      }
    ]
    let replay: any
    let uploads = 0
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (String(url).endsWith('/files')) {
        uploads++
        return Response.json({ id: 'file-video' })
      }
      const body = JSON.parse(init!.body as string)
      if (body.stream)
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' }
        })
      replay = body
      return completion()
    })
    const model = setup(fetch)
    const result = streamText({ model, messages: videoMessages, tools, maxRetries: 0 })
    const chunks: unknown[] = []
    for await (const chunk of result.fullStream) chunks.push(chunk)
    expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'tool-call',
        toolName: 'video_read',
        providerExecuted: true,
        input: expect.objectContaining({ type: 'read', modalities: ['frames', 'audio'] })
      })
    )
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'tool-result',
        toolName: 'video_read',
        output: expect.objectContaining({ execution: 'server' })
      })
    )
    const response = await result.response
    await generateText({
      model,
      messages: [...videoMessages, ...response.messages, { role: 'user', content: 'Inspect again' }],
      tools,
      providerOptions: { openai: { store: false } },
      maxRetries: 0
    })
    expect(uploads).toBe(1)
    expect(replay.input).toContainEqual(expect.objectContaining({ type: 'video_read_call', call_id: 'call_video' }))
    expect(replay.input).toContainEqual(
      expect.objectContaining({ type: 'video_read_call_output', call_id: 'call_video' })
    )
  })

  it('does not call Responses when upload fails and permits a later retry', async () => {
    let uploads = 0
    let responses = 0
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url).endsWith('/files')) {
        if (++uploads === 1) return Response.json({ error: { message: 'upload unavailable' } }, { status: 503 })
        return Response.json({ id: 'file-retry' })
      }
      responses++
      return completion()
    })
    const model = setup(fetch)
    await expect(generateText({ model, messages: videoMessages, tools, maxRetries: 0 })).rejects.toThrow(
      'upload unavailable'
    )
    expect(responses).toBe(0)
    await generateText({ model, messages: videoMessages, tools, maxRetries: 0 })
    expect(uploads).toBe(2)
    expect(responses).toBe(1)
  })

  it('stops after cancellation even when the upload transport returns a file ID', async () => {
    const controller = new AbortController()
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      expect(String(url).endsWith('/files')).toBe(true)
      expect(init!.signal).toBeDefined()
      controller.abort()
      return Response.json({ id: 'file-cancelled' })
    })
    await expect(
      generateText({
        model: setup(fetch),
        messages: videoMessages,
        tools,
        abortSignal: controller.signal,
        maxRetries: 0
      })
    ).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

it.each([false, true])('rejects unavailable hosted video tool before upload (collision=%s)', async (collision) => {
  const fetch = vi.fn<typeof globalThis.fetch>()
  let error: unknown
  try {
    await generateText({
      model: setup(fetch),
      messages: videoMessages,
      maxRetries: 0,
      tools: collision ? { video_read: tool({ inputSchema: jsonSchema({ type: 'object' }) }) } : tools,
      ...(collision ? {} : { activeTools: [] })
    })
  } catch (caught) {
    error = caught
  }
  expect(error).toBeDefined()
  const status = vi.fn()
  openaiErrorHandler({ code: 'UNKNOWN', error: serializeError(error), status } as never)
  expect(status).toHaveBeenCalledWith(
    400,
    expect.objectContaining({ error: expect.objectContaining({ message: expect.stringContaining('video_read') }) })
  )
  expect(fetch).not.toHaveBeenCalled()
})
