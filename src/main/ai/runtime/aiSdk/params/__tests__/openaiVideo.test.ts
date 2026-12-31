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

  it('drops dangling calls for a pruned older video while preserving the active video and tool', async () => {
    let body: any
    let uploads = 0
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (String(url).endsWith('/files')) {
        uploads++
        return Response.json({ id: 'file-video-b' })
      }
      body = JSON.parse(init!.body as string)
      return completion()
    })
    const model = setup(fetch)
    await generateText({
      model,
      tools,
      providerOptions: { openai: { store: false } },
      maxRetries: 0,
      messages: [
        { role: 'user', content: '[media omitted from this request to fit budget; name=video-a.mp4]' },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call_video_a',
              toolName: 'video_read',
              providerExecuted: true,
              input: {
                type: 'read',
                execution: 'server',
                fileId: 'file-video-a',
                startSeconds: 0,
                endSeconds: 5,
                modalities: ['frames']
              }
            },
            {
              type: 'tool-result',
              toolCallId: 'call_video_a',
              toolName: 'video_read',
              output: { type: 'json', value: { type: 'read', execution: 'server', output: { frames: [] } } }
            },
            { type: 'text', text: 'Video A summary' }
          ]
        },
        {
          role: 'user',
          content: [
            { type: 'file', data: video, mediaType: 'video/mp4', filename: 'video-b.mp4' },
            { type: 'text', text: 'Compare with video B' }
          ]
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call_video_b',
              toolName: 'video_read',
              providerExecuted: true,
              input: {
                type: 'read',
                execution: 'server',
                fileId: 'file-video-b',
                startSeconds: 0,
                endSeconds: 5,
                modalities: ['frames']
              }
            },
            {
              type: 'tool-result',
              toolCallId: 'call_video_b',
              toolName: 'video_read',
              output: { type: 'json', value: { type: 'read', execution: 'server', output: { frames: [] } } }
            },
            { type: 'text', text: 'Video B summary' }
          ]
        },
        { role: 'user', content: 'Compare both' }
      ]
    })

    expect(uploads).toBe(1)
    expect(body.input).toContainEqual(
      expect.objectContaining({
        role: 'user',
        content: expect.arrayContaining([
          { type: 'input_video_reference', execution: 'server', file_id: 'file-video-b' }
        ])
      })
    )
    expect(body.input).toContainEqual(
      expect.objectContaining({ type: 'video_read_call', call_id: 'call_video_b', file_id: 'file-video-b' })
    )
    expect(body.input).toContainEqual(
      expect.objectContaining({ type: 'video_read_call_output', call_id: 'call_video_b' })
    )
    expect(body.input).not.toContainEqual(expect.objectContaining({ call_id: 'call_video_a' }))
    const serialized = JSON.stringify(body.input)
    expect(serialized).toContain('Video A summary')
    expect(serialized).toContain('Video B summary')
    expect(body.tools).toContainEqual({ type: 'video_read', execution: 'server' })
  })

  it('drops stale video_read calls when an unpruned video re-uploads with a new file_id', async () => {
    let body: any
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (String(url).endsWith('/files')) return Response.json({ id: 'file-new' })
      body = JSON.parse(init!.body as string)
      return completion()
    })
    const model = setup(fetch)
    await generateText({
      model,
      tools,
      providerOptions: { openai: { store: false } },
      maxRetries: 0,
      messages: [
        ...videoMessages,
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call_meta_old',
              toolName: 'video_read',
              providerExecuted: true,
              input: { type: 'metadata', execution: 'server', fileId: 'file-old' }
            },
            {
              type: 'tool-result',
              toolCallId: 'call_meta_old',
              toolName: 'video_read',
              output: {
                type: 'json',
                value: {
                  type: 'metadata',
                  execution: 'server',
                  output: { durationSeconds: 5, width: 1280, height: 720, sourceFps: 30, hasAudio: true }
                }
              }
            },
            {
              type: 'tool-call',
              toolCallId: 'call_read_old',
              toolName: 'video_read',
              providerExecuted: true,
              input: JSON.stringify({
                type: 'read',
                execution: 'server',
                fileId: 'file-old',
                startSeconds: 0,
                endSeconds: 5,
                modalities: ['frames']
              })
            },
            {
              type: 'tool-result',
              toolCallId: 'call_read_old',
              toolName: 'video_read',
              output: { type: 'json', value: { type: 'read', execution: 'server', output: { frames: [] } } }
            },
            { type: 'text', text: 'Earlier analysis' }
          ]
        },
        { role: 'user', content: 'Check 0:03 again' }
      ]
    })

    expect(body.input).toContainEqual(
      expect.objectContaining({
        role: 'user',
        content: expect.arrayContaining([{ type: 'input_video_reference', execution: 'server', file_id: 'file-new' }])
      })
    )
    const videoCallTypes = new Set([
      'video_read_call',
      'video_read_call_output',
      'video_metadata_call',
      'video_metadata_call_output'
    ])
    expect(body.input.filter((item: any) => videoCallTypes.has(item.type))).toEqual([])
    const serialized = JSON.stringify(body.input)
    expect(serialized).toContain('Earlier analysis')
    expect(serialized).toContain('Check 0:03 again')
    expect(body.tools).toContainEqual({ type: 'video_read', execution: 'server' })
  })

  it('drops video_read-only assistant messages and clears toolChoice targeting the removed tool', async () => {
    let body: any
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      body = JSON.parse(init!.body as string)
      return completion()
    })
    const model = setup(fetch)
    await generateText({
      model,
      tools,
      toolChoice: { type: 'tool', toolName: 'video_read' },
      providerOptions: { openai: { store: false } },
      maxRetries: 0,
      messages: [
        { role: 'user', content: '[media omitted from this request to fit budget]' },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call_stale',
              toolName: 'video_read',
              providerExecuted: true,
              input: {
                type: 'read',
                execution: 'server',
                fileId: 'file-stale',
                startSeconds: 0,
                endSeconds: 5,
                modalities: ['frames']
              }
            },
            {
              type: 'tool-result',
              toolCallId: 'call_stale',
              toolName: 'video_read',
              output: { type: 'json', value: { type: 'read', execution: 'server', output: { frames: [] } } }
            }
          ]
        },
        { role: 'user', content: 'Continue' }
      ]
    })

    expect(
      body.input.filter((item: any) => item.type === 'video_read_call' || item.type === 'video_read_call_output')
    ).toEqual([])
    expect(body.input.every((item: any) => item.role !== 'assistant')).toBe(true)
    expect(body.tools).toBeUndefined()
    expect(body.tool_choice).toBeUndefined()
  })

  it('preserves caller-defined function video_read history in text-only conversations', async () => {
    let body: any
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      body = JSON.parse(init!.body as string)
      return completion()
    })
    const model = setup(fetch)
    await generateText({
      model,
      maxRetries: 0,
      tools: {
        video_read: tool({ inputSchema: jsonSchema({ type: 'object', properties: { url: { type: 'string' } } }) })
      },
      messages: [
        { role: 'user', content: 'Inspect url' },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'fn_call_1',
              toolName: 'video_read',
              input: { url: 'https://example.com/v.mp4' }
            }
          ]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'fn_call_1',
              toolName: 'video_read',
              output: { type: 'text', value: 'ok' }
            }
          ]
        },
        { role: 'assistant', content: 'Done' },
        { role: 'user', content: 'Thanks' }
      ]
    })

    expect(body.input).toContainEqual(
      expect.objectContaining({ type: 'function_call', call_id: 'fn_call_1', name: 'video_read' })
    )
    expect(body.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'fn_call_1' }))
    expect(body.tools).toContainEqual(expect.objectContaining({ type: 'function', name: 'video_read' }))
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
