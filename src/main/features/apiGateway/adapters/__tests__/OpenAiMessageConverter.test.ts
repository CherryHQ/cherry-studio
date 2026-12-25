import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { convertToModelMessages, generateText } from 'ai'
import { beforeEach, describe, expect, it } from 'vitest'

import { openaiThoughtSignatureCacheKey } from '../../reasoningCache'
import { type ExtendedChatCompletionCreateParams, OpenAiMessageConverter } from '../converters/OpenAiMessageConverter'

const converter = new OpenAiMessageConverter()

/** Build a minimal valid params object; spread overrides the fields under test. */
const params = (overrides: Partial<ExtendedChatCompletionCreateParams>): ExtendedChatCompletionCreateParams => ({
  model: 'provider:model',
  messages: [],
  ...overrides
})

describe('OpenAiMessageConverter', () => {
  it('preserves Chat JSON schema mode and inline attachments', async () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
    const request = params({
      response_format: { type: 'json_schema', json_schema: { name: 'answer', schema } },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', file: { filename: 'report.pdf', file_data: 'JVBERg==' } },
            { type: 'input_audio', input_audio: { format: 'wav', data: 'UklGRg==' } }
          ]
        }
      ]
    })
    expect(await converter.extractStreamOptions(request).output?.responseFormat).toMatchObject({
      type: 'json',
      name: 'answer',
      schema
    })
    expect(converter.toUIMessages(request)[0]?.parts).toEqual([
      {
        type: 'file',
        filename: 'report.pdf',
        mediaType: 'application/pdf',
        url: 'data:application/pdf;base64,JVBERg=='
      },
      { type: 'file', mediaType: 'audio/wav', url: 'data:audio/wav;base64,UklGRg==' }
    ])
  })

  it('normalizes the PDF data URL prefix and preserves the parameters and payload', () => {
    const fileData = 'DATA:Application/PDF;charset=UTF-8;BASE64,JVBERg=='
    const request = params({
      messages: [
        {
          role: 'user',
          content: [{ type: 'file', file: { filename: 'report.pdf', file_data: fileData } }]
        }
      ]
    })

    expect(converter.toUIMessages(request)[0]?.parts).toEqual([
      {
        type: 'file',
        filename: 'report.pdf',
        mediaType: 'application/pdf',
        url: 'data:application/pdf;charset=UTF-8;BASE64,JVBERg=='
      }
    ])
  })

  it.each(['data:application/pdf', 'DATA:application/pdf', 'DATA:Application/PDF'])(
    'sends a single PDF attachment to the OpenAI-compatible provider for %s',
    async (prefix) => {
      const request = params({
        messages: [
          {
            role: 'user',
            content: [{ type: 'file', file: { filename: 'report.pdf', file_data: `${prefix};base64,JVBERg==` } }]
          }
        ]
      })
      let sent: unknown
      const model = createOpenAICompatible({
        name: 'fixture',
        baseURL: 'https://example.test/v1',
        fetch: async (_url, init) => {
          sent = JSON.parse(String(init?.body))
          return Response.json({
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }]
          })
        }
      }).chatModel('fixture')

      const result = await generateText({
        model,
        messages: await convertToModelMessages(converter.toUIMessages(request)),
        maxRetries: 0
      })

      expect(result.text).toBe('OK')
      expect(sent).toMatchObject({
        messages: [
          {
            role: 'user',
            content: [{ type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERg==' } }]
          }
        ]
      })
    }
  )

  it('retains the original media type when the OpenAI-compatible provider rejects a PNG file attachment', async () => {
    const fileData =
      'DATA:IMAGE/PNG;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
    const request = params({
      messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'image.png', file_data: fileData } }] }]
    })
    const model = createOpenAICompatible({
      name: 'fixture',
      baseURL: 'https://example.test/v1',
      fetch: async () => {
        throw new Error('Unexpected upstream request for a PNG file attachment')
      }
    }).chatModel('fixture')

    const generation = generateText({
      model,
      messages: await convertToModelMessages(converter.toUIMessages(request)),
      maxRetries: 0
    })

    await expect(generation).rejects.toThrow(UnsupportedFunctionalityError)
    await expect(generation).rejects.toThrow('file part media type IMAGE/PNG')
  })

  it.each([
    { label: 'with filename', filename: 'report.pdf', fileData: 'data:;base64,JVBERi0xLjQKJSVFT0Y=' },
    { label: 'without filename', fileData: 'data:;base64,JVBERi0xLjQKJSVFT0Y=' },
    {
      label: 'parameterized uppercase prefix',
      filename: 'report.pdf',
      fileData: 'DATA:;charset=UTF-8;BASE64,JVBERi0xLjQKJSVFT0Y='
    }
  ])(
    'forwards media-type-less PDF data URLs ($label) to the OpenAI-compatible provider',
    async ({ filename, fileData }) => {
      const request = params({
        messages: [
          {
            role: 'user',
            content: [{ type: 'file', file: { ...(filename ? { filename } : {}), file_data: fileData } }]
          }
        ]
      })
      let sent: unknown
      const model = createOpenAICompatible({
        name: 'fixture',
        baseURL: 'https://example.test/v1',
        fetch: async (_url, init) => {
          sent = JSON.parse(String(init?.body))
          return Response.json({
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }]
          })
        }
      }).chatModel('fixture')

      const result = await generateText({
        model,
        messages: await convertToModelMessages(converter.toUIMessages(request)),
        maxRetries: 0
      })

      expect(result.text).toBe('OK')
      expect(sent).toMatchObject({
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'file',
                file: {
                  ...(filename ? { filename } : {}),
                  file_data: 'data:application/pdf;base64,JVBERi0xLjQKJSVFT0Y='
                }
              }
            ]
          }
        ]
      })
    }
  )

  it('normalizes media-type-less PDF data URLs while leaving non-PDF, non-base64, and explicit non-PDF files unchanged', async () => {
    const pdfBase64 = 'JVBERi0xLjQKJSVFT0Y='
    const parameterizedPdf = `DATA:;charset=UTF-8;BASE64,${pdfBase64}`
    const textUrl = 'data:;base64,SGVsbG8='
    const nonBase64Url = 'data:,%25PDF-1.4%0A%25%25EOF'
    const request = params({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', file: { filename: 'report.pdf', file_data: parameterizedPdf } },
            { type: 'file', file: { file_data: `data:;base64,${pdfBase64}` } },
            { type: 'file', file: { filename: 'report.pdf', file_data: textUrl } },
            { type: 'file', file: { file_data: textUrl } },
            { type: 'file', file: { filename: 'notes.txt', file_data: `data:;base64,${pdfBase64}` } },
            { type: 'file', file: { filename: 'report.pdf', file_data: nonBase64Url } }
          ]
        }
      ]
    })

    expect(converter.toUIMessages(request)[0]?.parts).toEqual([
      {
        type: 'file',
        filename: 'report.pdf',
        mediaType: 'application/pdf',
        url: `data:application/pdf;charset=UTF-8;BASE64,${pdfBase64}`
      },
      {
        type: 'file',
        filename: undefined,
        mediaType: 'application/pdf',
        url: `data:application/pdf;base64,${pdfBase64}`
      },
      {
        type: 'file',
        filename: 'report.pdf',
        mediaType: 'application/pdf',
        url: textUrl
      },
      {
        type: 'file',
        filename: undefined,
        mediaType: 'application/octet-stream',
        url: textUrl
      },
      {
        type: 'file',
        filename: 'notes.txt',
        mediaType: 'text/plain',
        url: `data:;base64,${pdfBase64}`
      },
      {
        type: 'file',
        filename: 'report.pdf',
        mediaType: 'application/pdf',
        url: nonBase64Url
      }
    ])

    const model = createOpenAICompatible({
      name: 'fixture',
      baseURL: 'https://example.test/v1',
      fetch: async () => {
        throw new Error('Unexpected upstream request for a non-PDF file attachment')
      }
    }).chatModel('fixture')

    const generation = generateText({
      model,
      messages: await convertToModelMessages(
        converter.toUIMessages(
          params({
            messages: [
              { role: 'user', content: [{ type: 'file', file: { filename: 'report.pdf', file_data: textUrl } }] }
            ]
          })
        )
      ),
      maxRetries: 0
    })

    await expect(generation).rejects.toThrow(UnsupportedFunctionalityError)
    await expect(generation).rejects.toThrow('file part media type ')
  })

  it('maps a developer message to a system UIMessage instead of dropping it', () => {
    const messages = converter.toUIMessages(params({ messages: [{ role: 'developer', content: 'Be terse.' }] }))
    expect(messages).toHaveLength(1)
    expect(messages[0].role).toBe('system')
    expect(messages[0].parts).toEqual([{ type: 'text', text: 'Be terse.' }])
  })

  it('prefers max_completion_tokens over the legacy max_tokens, falling back when absent', () => {
    expect(converter.extractStreamOptions(params({ max_completion_tokens: 100, max_tokens: 50 })).maxOutputTokens).toBe(
      100
    )
    expect(converter.extractStreamOptions(params({ max_tokens: 50 })).maxOutputTokens).toBe(50)
    expect(converter.extractStreamOptions(params({})).maxOutputTokens).toBeUndefined()
  })

  it('preserves the function the caller requires the model to invoke', () => {
    const request = params({ tool_choice: { type: 'function', function: { name: 'session_title' } } })
    expect(converter.extractStreamOptions(request).toolChoice).toEqual({ type: 'tool', toolName: 'session_title' })
    expect(converter.extractStreamOptions(params({ tool_choice: 'none' })).toolChoice).toBe('none')
  })

  it.each(['', null])('replays a zero-arg tool call with arguments %j as an empty input object', (args) => {
    const messages = converter.toUIMessages(
      params({
        messages: [
          {
            role: 'assistant',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'get_time', arguments: args as unknown as string } }
            ]
          },
          { role: 'tool', tool_call_id: 'c1', content: '12:00' }
        ]
      })
    )
    expect(messages[0].parts).toEqual([
      {
        type: 'dynamic-tool',
        toolName: 'get_time',
        toolCallId: 'c1',
        state: 'output-available',
        input: {},
        output: '12:00'
      }
    ])
  })
})

describe('OpenAiMessageConverter.toAiSdkTools blank names', () => {
  beforeEach(() => {
    mockMainLoggerService.warn.mockClear()
  })

  it('drops blank function names and warns once with original request locations', () => {
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          { type: 'function', function: { name: '', description: 'empty' } },
          { type: 'function', function: { name: 'lookup' } },
          { type: 'function', function: { name: '   ', description: 'spaces' } },
          { type: 'function', function: { name: 'clock' } },
          { type: 'function', function: { name: '\t\n' } }
        ]
      })
    )

    expect.soft(Object.keys(tools ?? {})).toEqual(['lookup', 'clock'])
    expect
      .soft(mockMainLoggerService.warn)
      .toHaveBeenCalledExactlyOnceWith('Dropped tools with empty or whitespace-only names before provider request', {
        inputFormat: 'openai',
        model: params({}).model,
        droppedTools: [
          { index: 0, path: 'tools[0].function.name', name: '', description: 'empty' },
          { index: 2, path: 'tools[2].function.name', name: '   ', description: 'spaces' },
          { index: 4, path: 'tools[4].function.name', name: '\t\n', description: undefined }
        ]
      })
  })

  it('drops entries whose name is not a string (missing/null)', () => {
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          { type: 'function', function: { name: undefined } },
          { type: 'function', function: { name: 'lookup' } },
          { type: 'function', function: { name: null } }
        ] as unknown as ExtendedChatCompletionCreateParams['tools']
      })
    )

    expect(Object.keys(tools ?? {})).toEqual(['lookup'])
    expect(mockMainLoggerService.warn).toHaveBeenCalledExactlyOnceWith(
      'Dropped tools with empty or whitespace-only names before provider request',
      {
        inputFormat: 'openai',
        model: params({}).model,
        droppedTools: [
          { index: 0, path: 'tools[0].function.name', name: undefined, description: undefined },
          { index: 2, path: 'tools[2].function.name', name: null, description: undefined }
        ]
      }
    )
  })

  it('returns undefined when every function name is blank', () => {
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          { type: 'function', function: { name: '' } },
          { type: 'function', function: { name: '   ' } },
          { type: 'function', function: { name: '\t\n' } }
        ]
      })
    )

    expect.soft(tools).toBeUndefined()
    expect
      .soft(mockMainLoggerService.warn)
      .toHaveBeenCalledExactlyOnceWith('Dropped tools with empty or whitespace-only names before provider request', {
        inputFormat: 'openai',
        model: params({}).model,
        droppedTools: [
          { index: 0, path: 'tools[0].function.name', name: '', description: undefined },
          { index: 1, path: 'tools[1].function.name', name: '   ', description: undefined },
          { index: 2, path: 'tools[2].function.name', name: '\t\n', description: undefined }
        ]
      })
  })

  it('preserves retained tool names and definitions while filtering blank entries', () => {
    const schema = { type: 'object' as const, properties: { city: { type: 'string' } }, required: ['city'] }
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          {
            type: 'function',
            function: { name: ' lookup ', description: 'Find a city', parameters: schema, strict: false }
          },
          { type: 'function', function: { name: '' } },
          {
            type: 'function',
            function: {
              name: 'clock',
              description: 'Read the clock',
              parameters: { type: 'object', properties: {} },
              strict: true
            }
          }
        ]
      })
    )

    expect.soft(Object.keys(tools ?? {})).toEqual([' lookup ', 'clock'])
    expect(tools?.[' lookup ']).toMatchObject({ description: 'Find a city', strict: false })
    expect(tools?.[' lookup '].inputSchema).toHaveProperty('jsonSchema', schema)
    expect(tools?.clock).toMatchObject({ description: 'Read the clock', strict: true })
    expect(tools?.clock.inputSchema).toHaveProperty('jsonSchema', { type: 'object', properties: {} })
  })

  it.each([undefined, [], [{ type: 'function' as const, function: { name: 'lookup' } }]])(
    'does not warn when no names are dropped (%j)',
    (tools) => {
      const result = converter.toAiSdkTools(params({ tools }))
      expect(result ? Object.keys(result) : undefined).toEqual(tools?.length ? ['lookup'] : undefined)
      expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
    }
  )

  it('preserves incoming tool_calls[].extra_content including sibling fields on callProviderMetadata', () => {
    const request = params({
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_ext',
              type: 'function',
              function: { name: 'read', arguments: '{}' },
              extra_content: { sibling: 'kept', google: { thought_signature: 'wire-sig' } }
            } as NonNullable<
              Extract<ExtendedChatCompletionCreateParams['messages'][number], { role: 'assistant' }>['tool_calls']
            >[number]
          ]
        },
        { role: 'tool', tool_call_id: 'call_ext', content: 'ok' }
      ]
    })

    const messages = converter.toUIMessages(request)
    expect(messages[0]?.parts[0]).toMatchObject({
      type: 'dynamic-tool',
      toolCallId: 'call_ext',
      callProviderMetadata: {
        openaiCompatible: {
          extra_content: { sibling: 'kept', google: { thought_signature: 'wire-sig' } }
        }
      }
    })
  })

  it('restores cached tool thought signature only when replayRouteId matches', () => {
    const cache = new Map<string, string>([
      [openaiThoughtSignatureCacheKey('route-origin', 'call_cached'), 'cached-sig']
    ])
    const googleReasoningCache = { get: (key: string) => cache.get(key) }
    const request = params({
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_cached', type: 'function', function: { name: 'read', arguments: '{}' } }]
        },
        { role: 'tool', tool_call_id: 'call_cached', content: 'ok' }
      ]
    })

    const matching = new OpenAiMessageConverter({ googleReasoningCache, replayRouteId: 'route-origin' }).toUIMessages(
      request
    )
    expect(matching[0]?.parts[0]).toMatchObject({
      type: 'dynamic-tool',
      toolCallId: 'call_cached',
      callProviderMetadata: { google: { thoughtSignature: 'cached-sig' } }
    })

    const foreign = new OpenAiMessageConverter({ googleReasoningCache, replayRouteId: 'route-other' }).toUIMessages(
      request
    )
    expect(foreign[0]?.parts[0]).not.toHaveProperty('callProviderMetadata')
  })
})
