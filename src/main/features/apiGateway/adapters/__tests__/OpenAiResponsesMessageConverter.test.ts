import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { convertToModelMessages, generateText, streamText } from 'ai'
import { beforeEach, describe, expect, it } from 'vitest'

import type OpenAI from '@cherrystudio/openai'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import {
  OpenAiResponsesMessageConverter,
  type ResponsesCreateParams
} from '../converters/OpenAiResponsesMessageConverter'
import { AiSdkToOpenAiResponsesSse } from '../stream/AiSdkToOpenAiResponsesSse'

const converter = new OpenAiResponsesMessageConverter()
const ISSUE_PDF_BASE64 = 'JVBERi0xLjQKJSVFT0Y='
const EXPECTED_PDF_FILE_DATA = 'data:application/pdf;base64,JVBERi0xLjQKJSVFT0Y='

const params = (overrides: Partial<ResponsesCreateParams>): ResponsesCreateParams => ({
  model: 'openai:gpt-4',
  ...overrides
})

describe('OpenAiResponsesMessageConverter.toUIMessages', () => {
  it('retains JSON schema and an attachment-only input with a signed PDF URL', async () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
    const url = 'https://files.example/doc.pdf?signature=test'
    const request = params({
      text: { format: { type: 'json_schema', name: 'answer', schema, strict: true } },
      input: [{ role: 'user', content: [{ type: 'input_file', file_url: url }] }]
    })
    expect(await converter.extractStreamOptions(request).output?.responseFormat).toMatchObject({
      type: 'json',
      name: 'answer',
      schema
    })
    expect(converter.toUIMessages(request)[0]?.parts).toEqual([{ type: 'file', mediaType: 'application/pdf', url }])
  })

  it('normalizes the PDF data URL prefix on user input_file and preserves parameters and payload', () => {
    const request = params({
      input: [
        {
          role: 'user',
          content: [
            {
              type: 'input_file',
              filename: 'report.pdf',
              file_data: 'DATA:Application/PDF;charset=UTF-8;BASE64,JVBERg=='
            }
          ]
        }
      ] as ResponsesCreateParams['input']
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

  it.each(['data:application/pdf', 'DATA:application/pdf', 'DATA:Application/PDF', 'data:'])(
    'sends a single user input_file PDF attachment to the OpenAI-compatible provider for %s',
    async (prefix) => {
      const request = params({
        input: [
          {
            role: 'user',
            content: [{ type: 'input_file', filename: 'report.pdf', file_data: `${prefix};base64,${ISSUE_PDF_BASE64}` }]
          }
        ] as ResponsesCreateParams['input']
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

      const result = generateText({
        model,
        messages: await convertToModelMessages(converter.toUIMessages(request)),
        maxRetries: 0
      })

      await expect.soft(result.then((generation) => generation.text)).resolves.toBe('OK')
      expect(sent).toMatchObject({
        messages: [
          {
            role: 'user',
            content: [{ type: 'file', file: { file_data: EXPECTED_PDF_FILE_DATA } }]
          }
        ]
      })
    }
  )

  it('streams a response when user input_file carries a media-type-less PDF data URL', async () => {
    const request = params({
      input: [
        {
          role: 'user',
          content: [{ type: 'input_file', filename: 'report.pdf', file_data: `data:;base64,${ISSUE_PDF_BASE64}` }]
        }
      ] as ResponsesCreateParams['input']
    })
    let sent: unknown
    const model = createOpenAICompatible({
      name: 'fixture',
      baseURL: 'https://example.test/v1',
      fetch: async (_url, init) => {
        sent = JSON.parse(String(init?.body))
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } }
        )
      }
    }).chatModel('fixture')

    const result = streamText({
      model,
      messages: await convertToModelMessages(converter.toUIMessages(request)),
      maxRetries: 0
    })

    await expect.soft(result.text).resolves.toBe('OK')
    expect(sent).toMatchObject({
      messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: EXPECTED_PDF_FILE_DATA } }] }]
    })
  })

  it('retains the original media type when the OpenAI-compatible provider rejects a PNG user input_file attachment', async () => {
    const fileData =
      'DATA:IMAGE/PNG;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
    const request = params({
      input: [
        { role: 'user', content: [{ type: 'input_file', filename: 'image.png', file_data: fileData }] }
      ] as ResponsesCreateParams['input']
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

  it('emits a leading system message from instructions and a user message from a string input', () => {
    const msgs = converter.toUIMessages(params({ instructions: 'Be terse.', input: 'hi' }))
    expect(msgs[0]).toMatchObject({ role: 'system', parts: [{ type: 'text', text: 'Be terse.' }] })
    expect(msgs[1]).toMatchObject({ role: 'user', parts: [{ type: 'text', text: 'hi' }] })
  })

  it('converts EasyInputMessage roles (developer → system, user text + image)', () => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          { role: 'developer', content: 'sys' },
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'look' },
              { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' }
            ]
          }
        ] as ResponsesCreateParams['input']
      })
    )
    expect(msgs[0]).toMatchObject({ role: 'system', parts: [{ type: 'text', text: 'sys' }] })
    expect(msgs[1].role).toBe('user')
    expect(msgs[1].parts).toEqual([
      { type: 'text', text: 'look' },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' }
    ])
  })

  it.each(['streaming', 'non-streaming'] as const)(
    'preserves the assistant answer when replaying %s gateway output with reasoning and a tool result',
    (mode) => {
      const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-4' })
      adapter.transformChunk({
        type: 'reasoning-delta',
        id: 'r1',
        delta: 'Remember the token before looking up weather.'
      })
      adapter.transformChunk({ type: 'reasoning-end', id: 'r1' })
      adapter.transformChunk({ type: 'text-delta', id: 't1', delta: 'The token is BLUE-739.' })
      adapter.transformChunk({
        type: 'tool-input-available',
        toolCallId: 'c1',
        toolName: 'get_weather',
        input: { city: 'SF' }
      })
      adapter.transformChunk({ type: 'finish', finishReason: 'tool-calls' })
      const completed = adapter.finalizeEvents().find((event) => event.type === 'response.completed')
      expect(completed).toBeDefined()
      const response = mode === 'streaming' ? completed!.response : adapter.buildNonStreamingResponse()

      const msgs = converter.toUIMessages(
        params({
          input: [
            { role: 'user', content: 'Choose a token, then check the weather.' },
            ...response.output,
            { type: 'function_call_output', call_id: 'c1', output: '72F' },
            { role: 'user', content: 'What was the token you chose?' }
          ]
        })
      )

      expect(msgs.map(({ role, parts }) => ({ role, parts }))).toMatchObject([
        { role: 'user', parts: [{ type: 'text', text: 'Choose a token, then check the weather.' }] },
        { role: 'assistant', parts: [{ type: 'reasoning', text: 'Remember the token before looking up weather.' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'The token is BLUE-739.' }] },
        {
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'get_weather',
              toolCallId: 'c1',
              state: 'output-available',
              input: { city: 'SF' },
              output: '72F'
            }
          ]
        },
        { role: 'user', parts: [{ type: 'text', text: 'What was the token you chose?' }] }
      ])
    }
  )

  it('preserves every output_text part in order when replaying an output message', () => {
    const message: OpenAI.Responses.ResponseOutputMessage = {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [
        { type: 'output_text', text: 'First paragraph.', annotations: [] },
        { type: 'output_text', text: 'Second paragraph.', annotations: [] }
      ]
    }
    expect(converter.toUIMessages(params({ input: [message] }))).toMatchObject([
      {
        role: 'assistant',
        parts: [
          { type: 'text', text: 'First paragraph.' },
          { type: 'text', text: 'Second paragraph.' }
        ]
      }
    ])
  })

  it.each(['The token is BLUE-739.', [{ type: 'input_text' as const, text: 'The token is BLUE-739.' }]])(
    'continues to accept assistant EasyInputMessage content: %j',
    (content) => {
      expect(converter.toUIMessages(params({ input: [{ role: 'assistant', content }] }))).toMatchObject([
        { role: 'assistant', parts: [{ type: 'text', text: 'The token is BLUE-739.' }] }
      ])
    }
  )

  it('pairs a function_call with its function_call_output into an output-available part', () => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          { type: 'function_call', call_id: 'c1', name: 'get_weather', arguments: '{"city":"SF"}' },
          { type: 'function_call_output', call_id: 'c1', output: '72F' }
        ] as ResponsesCreateParams['input']
      })
    )
    const part = msgs.find((m) => m.role === 'assistant')?.parts[0]
    expect(part).toMatchObject({
      type: 'dynamic-tool',
      toolName: 'get_weather',
      toolCallId: 'c1',
      state: 'output-available',
      input: { city: 'SF' },
      output: '72F'
    })
  })

  it('relocates function_call_output images into a user message and keeps placeholders in the output', () => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          { type: 'function_call', call_id: 'c1', name: 'generate_image', arguments: '{}' },
          {
            type: 'function_call_output',
            call_id: 'c1',
            output: [
              { type: 'input_text', text: 'done' },
              { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }
            ]
          }
        ] as ResponsesCreateParams['input']
      })
    )
    const output = (msgs[0].parts[0] as { output?: unknown }).output
    expect(output).toContain('done')
    expect(output).toContain('[tool-result attachment call_id="c1" image=1] (image/png)')
    expect(output).not.toContain('AAAA')
    expect(msgs[1]).toMatchObject({
      role: 'user',
      parts: [
        { type: 'text', text: expect.stringContaining('call_id="c1"') },
        { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' }
      ]
    })
  })

  it('keeps call ids attached to relocated files when parallel outputs arrive out of order', () => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          { type: 'function_call', call_id: 'c1', name: 'generate_image', arguments: '{"prompt":"first"}' },
          { type: 'function_call', call_id: 'c2', name: 'generate_image', arguments: '{"prompt":"second"}' },
          {
            type: 'function_call_output',
            call_id: 'c2',
            output: [{ type: 'input_image', image_url: 'data:image/png;base64,BBBB' }]
          },
          {
            type: 'function_call_output',
            call_id: 'c1',
            output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }]
          }
        ] as ResponsesCreateParams['input']
      })
    )

    expect((msgs[0].parts[0] as { output?: string }).output).toContain('call_id="c1"')
    expect((msgs[0].parts[1] as { output?: string }).output).toContain('call_id="c2"')
    expect(msgs[1].parts).toEqual([
      { type: 'text', text: expect.stringContaining('call_id="c2"') },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,BBBB' }
    ])
    expect(msgs[2].parts).toEqual([
      { type: 'text', text: expect.stringContaining('call_id="c1"') },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' }
    ])
  })

  it('relocates input_file outputs (file_data and file_url) into user file parts, preserving filename', () => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          { type: 'function_call', call_id: 'c1', name: 'export_report', arguments: '{}' },
          {
            type: 'function_call_output',
            call_id: 'c1',
            output: [
              { type: 'input_file', file_data: 'JVBERI', filename: 'report.pdf' },
              { type: 'input_file', file_url: 'https://files.example/doc.pdf' }
            ]
          }
        ] as ResponsesCreateParams['input']
      })
    )
    const output = (msgs[0].parts[0] as { output?: unknown }).output
    expect(output).toContain('[tool-result attachment call_id="c1" file=1] (application/pdf, report.pdf)')
    expect(output).toContain('[tool-result attachment call_id="c1" file=2] (application/pdf)')
    expect(output).not.toContain('JVBERI')
    expect(msgs[1]).toMatchObject({
      role: 'user',
      parts: [
        { type: 'text', text: expect.stringContaining('call_id="c1"') },
        {
          type: 'file',
          mediaType: 'application/pdf',
          url: 'data:application/pdf;base64,JVBERI',
          filename: 'report.pdf'
        },
        { type: 'text', text: expect.stringContaining('call_id="c1"') },
        { type: 'file', mediaType: 'application/pdf', url: 'https://files.example/doc.pdf' }
      ]
    })
  })

  it.each(['data:application/pdf', 'DATA:Application/PDF', 'data:'])(
    'sends a relocated function_call_output PDF input_file to the OpenAI-compatible provider for %s',
    async (prefix) => {
      const request = params({
        input: [
          { type: 'function_call', call_id: 'c1', name: 'export_report', arguments: '{}' },
          {
            type: 'function_call_output',
            call_id: 'c1',
            output: [{ type: 'input_file', filename: 'report.pdf', file_data: `${prefix};base64,${ISSUE_PDF_BASE64}` }]
          }
        ] as ResponsesCreateParams['input']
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

      const result = generateText({
        model,
        messages: await convertToModelMessages(converter.toUIMessages(request)),
        maxRetries: 0
      })

      await expect.soft(result.then((generation) => generation.text)).resolves.toBe('OK')
      expect(sent).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({
            role: 'user',
            content: expect.arrayContaining([
              expect.objectContaining({
                type: 'file',
                file: expect.objectContaining({ file_data: EXPECTED_PDF_FILE_DATA })
              })
            ])
          })
        ])
      })
    }
  )

  it('normalizes media-type-less PDF data URLs without double-wrapping and leaves non-PDF data URLs unchanged', () => {
    const rawPdfUrl = `data:;base64,${ISSUE_PDF_BASE64}`
    const rawParameterizedPdfUrl = `DATA:;charset=UTF-8;BASE64,${ISSUE_PDF_BASE64}`
    const expectedParameterizedPdfUrl = `data:application/pdf;charset=UTF-8;BASE64,${ISSUE_PDF_BASE64}`
    const textUrl = 'data:;base64,SGVsbG8='
    const pngUrl = `DATA:IMAGE/PNG;base64,${ISSUE_PDF_BASE64}`
    const nonBase64Url = 'data:,%25PDF-1.4%0A%25%25EOF'
    const msgs = converter.toUIMessages(
      params({
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_file', filename: 'report.pdf', file_data: rawParameterizedPdfUrl },
              { type: 'input_file', file_data: rawPdfUrl },
              { type: 'input_file', file_data: textUrl },
              { type: 'input_file', filename: 'report.pdf', file_data: textUrl },
              { type: 'input_file', filename: 'report.pdf', file_data: pngUrl },
              { type: 'input_file', filename: 'report.pdf', file_data: nonBase64Url }
            ]
          },
          { type: 'function_call', call_id: 'c1', name: 'export_report', arguments: '{}' },
          {
            type: 'function_call_output',
            call_id: 'c1',
            output: [
              { type: 'input_file', filename: 'output.pdf', file_data: rawParameterizedPdfUrl },
              { type: 'input_file', filename: 'output.pdf', file_data: textUrl },
              { type: 'input_file', file_data: rawPdfUrl }
            ]
          }
        ] as ResponsesCreateParams['input']
      })
    )

    expect(msgs[0]?.parts).toMatchObject([
      { type: 'file', mediaType: 'application/pdf', url: expectedParameterizedPdfUrl },
      { type: 'file', mediaType: 'application/pdf', url: EXPECTED_PDF_FILE_DATA },
      { type: 'file', url: textUrl },
      { type: 'file', url: textUrl },
      { type: 'file', mediaType: 'image/png', url: pngUrl },
      { type: 'file', url: nonBase64Url }
    ])
    expect(msgs[2]?.parts.filter((part) => part.type === 'file')).toMatchObject([
      { type: 'file', mediaType: 'application/pdf', url: expectedParameterizedPdfUrl },
      { type: 'file', url: textUrl },
      { type: 'file', mediaType: 'application/octet-stream', url: rawPdfUrl }
    ])
  })

  it.each([
    'https://files.example/doc.pdf?signature=test',
    'https://files.example/doc.pdf#page=2',
    'https://files.example/doc.pdf?next=https://other.example/done.html'
  ])('strips query and fragment when resolving MIME type for function_call_output file_url %s', (fileUrl) => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          { type: 'function_call', call_id: 'c1', name: 'export_report', arguments: '{}' },
          {
            type: 'function_call_output',
            call_id: 'c1',
            output: [{ type: 'input_file', file_url: fileUrl }]
          }
        ] as ResponsesCreateParams['input']
      })
    )

    expect((msgs[0].parts[0] as { output?: unknown }).output).toContain(
      '[tool-result attachment call_id="c1" file=1] (application/pdf)'
    )
    expect(msgs[1]?.parts[1]).toEqual({
      type: 'file',
      mediaType: 'application/pdf',
      url: fileUrl
    })
  })

  it('falls back to file_url path MIME type when function_call_output input_file filename has no extension', () => {
    const fileUrl = 'https://files.example/doc.pdf?signature=test'
    const msgs = converter.toUIMessages(
      params({
        input: [
          { type: 'function_call', call_id: 'c1', name: 'export_report', arguments: '{}' },
          {
            type: 'function_call_output',
            call_id: 'c1',
            output: [{ type: 'input_file', filename: 'Quarterly Report', file_url: fileUrl }]
          }
        ] as ResponsesCreateParams['input']
      })
    )

    expect((msgs[0].parts[0] as { output?: unknown }).output).toContain(
      '[tool-result attachment call_id="c1" file=1] (application/pdf, Quarterly Report)'
    )
    expect(msgs[1]?.parts[1]).toEqual({
      type: 'file',
      mediaType: 'application/pdf',
      filename: 'Quarterly Report',
      url: fileUrl
    })
  })

  it('uses file_data when function_call_output input_file supplies an empty file_url', () => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          { type: 'function_call', call_id: 'c1', name: 'export_report', arguments: '{}' },
          {
            type: 'function_call_output',
            call_id: 'c1',
            output: [{ type: 'input_file', file_url: '', file_data: 'JVBERg==', filename: 'report.pdf' }]
          }
        ] as ResponsesCreateParams['input']
      })
    )

    expect(msgs[1]?.parts[1]).toEqual({
      type: 'file',
      mediaType: 'application/pdf',
      filename: 'report.pdf',
      url: 'data:application/pdf;base64,JVBERg=='
    })
  })

  it('forwards a signed PDF file_url from function_call_output to the Anthropic provider', async () => {
    const fileUrl = 'https://files.example/doc.pdf?signature=test'
    const request = params({
      input: [
        { type: 'function_call', call_id: 'c1', name: 'export_report', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'c1',
          output: [{ type: 'input_file', file_url: fileUrl }]
        }
      ] as ResponsesCreateParams['input']
    })
    let sent: unknown
    const model = createAnthropic({
      apiKey: 'test',
      fetch: async (_url, init) => {
        sent = JSON.parse(String(init?.body))
        return Response.json({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 }
        })
      }
    })('claude-sonnet-4-5')

    const result = await generateText({
      model,
      messages: await convertToModelMessages(converter.toUIMessages(request)),
      maxRetries: 0
    })

    expect(result.text).toBe('OK')
    expect(sent).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: expect.arrayContaining([
            expect.objectContaining({
              type: 'document',
              source: { type: 'url', url: fileUrl }
            })
          ])
        })
      ])
    })
  })

  it('downgrades file_id-only input_file outputs to a placeholder (not resolvable cross-vendor)', () => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          { type: 'function_call', call_id: 'c1', name: 'export_report', arguments: '{}' },
          {
            type: 'function_call_output',
            call_id: 'c1',
            output: [{ type: 'input_file', file_id: 'file-abc' }]
          }
        ] as ResponsesCreateParams['input']
      })
    )
    expect((msgs[0].parts[0] as { output?: unknown }).output).toContain(
      '[unsupported input_file tool output item omitted]'
    )
    expect(msgs).toHaveLength(1)
  })

  it('emits an input-available part when a function_call has no output, and tolerates bad JSON args', () => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          { type: 'function_call', call_id: 'c2', name: 'f', arguments: 'not-json' }
        ] as ResponsesCreateParams['input']
      })
    )
    const part = msgs.find((m) => m.role === 'assistant')?.parts[0]
    expect(part).toMatchObject({ type: 'dynamic-tool', state: 'input-available', input: { raw: 'not-json' } })
  })

  it('maps an echoed reasoning item to an assistant reasoning part, ahead of the call it preceded', () => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'weigh options' }] },
          { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' }
        ] as ResponsesCreateParams['input']
      })
    )
    expect(msgs[0]).toMatchObject({ role: 'assistant', parts: [{ type: 'reasoning', text: 'weigh options' }] })
    expect(msgs[1]?.parts[0]).toMatchObject({ type: 'dynamic-tool', toolCallId: 'c1' })
  })

  it('prefers reasoning_text content over summary and retains encrypted-only items', () => {
    const msgs = converter.toUIMessages(
      params({
        input: [
          {
            type: 'reasoning',
            id: 'rs_1',
            summary: [{ type: 'summary_text', text: 'short' }],
            content: [{ type: 'reasoning_text', text: 'the raw chain' }]
          },
          { type: 'reasoning', id: 'rs_2', summary: [], encrypted_content: 'opaque' }
        ] as ResponsesCreateParams['input']
      })
    )
    expect(msgs).toHaveLength(2)
    expect(msgs[0]).toMatchObject({
      parts: expect.arrayContaining([
        {
          type: 'reasoning',
          text: 'the raw chain',
          providerMetadata: expect.objectContaining({
            openai: { itemId: 'rs_1', rawReasoningContent: true }
          })
        }
      ])
    })
    expect(msgs[1]).toMatchObject({
      parts: [
        {
          type: 'reasoning',
          text: '',
          providerMetadata: { openai: { itemId: 'rs_2', reasoningEncryptedContent: 'opaque' } }
        }
      ]
    })
  })

  // Catches losing native reasoning identity/ciphertext on either leg of a gateway continuation.
  it.each(['', 'weigh options'])('round-trips encrypted Responses reasoning with summary %j', async (summary) => {
    const adapter = new AiSdkToOpenAiResponsesSse({ model: 'openai:gpt-5' })
    const metadata = { openai: { itemId: 'rs_provider', reasoningEncryptedContent: 'encrypted-state' } }
    adapter.transformChunk({
      type: 'reasoning-start',
      id: 'rs_provider:0',
      providerMetadata: { openai: { itemId: 'rs_provider', reasoningEncryptedContent: null } }
    })
    if (summary) adapter.transformChunk({ type: 'reasoning-delta', id: 'rs_provider:0', delta: summary })
    adapter.transformChunk({ type: 'reasoning-end', id: 'rs_provider:0', providerMetadata: metadata })
    adapter.transformChunk({ type: 'finish', finishReason: 'stop' })
    const completed = adapter.finalizeEvents().find((event) => event.type === 'response.completed')!
    const reasoning = completed.response.output.find((item) => item.type === 'reasoning')
    expect(reasoning).toMatchObject({ id: 'rs_provider', encrypted_content: 'encrypted-state' })
    expect(reasoning).not.toHaveProperty('content')
    expect(adapter.buildNonStreamingResponse().output).toContainEqual(reasoning)
    let sent: { input: unknown[] } | undefined
    const model = createOpenAI({
      apiKey: 'fixture',
      fetch: async (_url, init) => {
        sent = JSON.parse(init!.body as string)
        return Response.json({
          id: 'resp_next',
          created_at: 0,
          model: 'gpt-5',
          output: [],
          usage: { input_tokens: 1, output_tokens: 0 }
        })
      }
    }).responses('gpt-5')
    await generateText({
      model,
      messages: await convertToModelMessages(
        converter.toUIMessages(params({ input: [reasoning!, { role: 'user', content: 'continue' }] }))
      ),
      providerOptions: { openai: { store: false } }
    })
    expect(sent!.input).toContainEqual({
      type: 'reasoning',
      id: 'rs_provider',
      encrypted_content: 'encrypted-state',
      summary: summary ? [{ type: 'summary_text', text: summary }] : []
    })
  })

  it('normalizes empty encrypted_content and replays persisted history without triggering content array 400', async () => {
    const uiMessages = converter.toUIMessages(
      params({
        input: [
          { type: 'reasoning', id: 'rs_31296_0002', encrypted_content: '', summary: [] },
          {
            type: 'reasoning',
            id: 'rs_raw_1',
            encrypted_content: '',
            summary: [],
            content: [{ type: 'reasoning_text', text: 'step 1' }]
          },
          { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'bash', arguments: '{"cmd":"ls"}' },
          { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
          { role: 'assistant', content: [{ type: 'output_text', text: 'checked' }] },
          { role: 'user', content: 'next step' }
        ] as ResponsesCreateParams['input']
      })
    )

    for (const message of uiMessages) {
      for (const part of message.parts) {
        if (part.type !== 'reasoning') continue
        for (const namespace of ['openai', 'azure', 'xai'] as const) {
          expect(part.providerMetadata?.[namespace]?.reasoningEncryptedContent).not.toBe('')
        }
      }
    }

    let sent: { input: Array<Record<string, unknown>> } | undefined
    const model = createOpenAI({
      apiKey: 'fixture',
      fetch: async (_url, init) => {
        sent = JSON.parse(String(init?.body))
        if (sent!.input.some((item) => item.type === 'reasoning' && !Array.isArray(item.content))) {
          return Response.json(
            { error: { message: "Invalid input: item['content'] is not an array" } },
            { status: 400 }
          )
        }
        return Response.json({
          id: 'resp_next',
          created_at: 0,
          model: 'qwen4-35b-a3b',
          output: [],
          usage: { input_tokens: 1, output_tokens: 0 }
        })
      }
    }).responses('qwen4-35b-a3b')

    await generateText({
      model,
      messages: await convertToModelMessages(uiMessages),
      providerOptions: { openai: { store: false } }
    })

    const reasoningItems = sent!.input.filter((item) => item.type === 'reasoning')
    expect(reasoningItems).toEqual([
      { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'step 1' }] }
    ])
    expect('encrypted_content' in reasoningItems[0]).toBe(false)
    expect(sent!.input.some((item) => item.id === 'rs_31296_0002')).toBe(false)
    expect(sent!.input).toContainEqual(
      expect.objectContaining({ type: 'function_call', call_id: 'call_1', name: 'bash', arguments: '{"cmd":"ls"}' })
    )
    expect(sent!.input).toContainEqual(
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_1', output: 'ok' })
    )
    expect(sent!.input).toContainEqual(
      expect.objectContaining({ role: 'assistant', content: [{ type: 'output_text', text: 'checked' }] })
    )
    expect(sent!.input).toContainEqual(
      expect.objectContaining({ role: 'user', content: [{ type: 'input_text', text: 'next step' }] })
    )
  })

  it('round-trips a native Responses item with separate plaintext and summary', async () => {
    const itemId = 'rs_provider'
    const summary = 'Short summary'
    const chain = 'Complete plaintext'
    const adapter = new AiSdkToOpenAiResponsesSse({ model: 'fixture' })
    const metadata = { openai: { itemId } }
    const rawMetadata = { openai: { itemId, rawReasoningContent: true } }
    const events = [
      ...adapter.transformChunk({ type: 'reasoning-start', id: 'summary', providerMetadata: metadata }),
      ...adapter.transformChunk({ type: 'reasoning-delta', id: 'summary', delta: summary, providerMetadata: metadata }),
      ...adapter.transformChunk({ type: 'reasoning-end', id: 'summary', providerMetadata: metadata }),
      ...adapter.transformChunk({ type: 'reasoning-start', id: 'raw', providerMetadata: rawMetadata }),
      ...adapter.transformChunk({ type: 'reasoning-delta', id: 'raw', delta: chain, providerMetadata: rawMetadata }),
      ...adapter.transformChunk({ type: 'reasoning-end', id: 'raw', providerMetadata: rawMetadata }),
      ...adapter.transformChunk({ type: 'finish', finishReason: 'stop' }),
      ...adapter.finalizeEvents()
    ]
    expect(events).toContainEqual(expect.objectContaining({ type: 'response.reasoning_text.delta', delta: chain }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'response.reasoning_text.done', text: chain }))
    const completed = events.find((event) => event.type === 'response.completed')!
    const reasoning = completed.response.output.find((item) => item.type === 'reasoning')
    const expected = {
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: summary }],
      content: [{ type: 'reasoning_text', text: chain }]
    }
    expect(reasoning).toMatchObject(expected)
    let sent: { input: unknown[] } | undefined
    const model = createOpenAI({
      apiKey: 'fixture',
      fetch: async (_url, init) => {
        sent = JSON.parse(String(init?.body))
        return Response.json({
          id: 'resp_next',
          created_at: 0,
          model: 'fixture',
          output: [],
          usage: { input_tokens: 1, output_tokens: 0 }
        })
      }
    }).responses('fixture')
    await generateText({
      model,
      messages: await convertToModelMessages(
        converter.toUIMessages(params({ input: [reasoning!, { role: 'user', content: 'continue' }] }))
      ),
      providerOptions: { openai: { store: false } }
    })
    expect(
      sent!.input.filter((item) => item && typeof item === 'object' && 'type' in item && item.type === 'reasoning')
    ).toEqual([expect.objectContaining(expected)])
  })

  it('returns an empty list when there is no input', () => {
    expect(converter.toUIMessages(params({}))).toEqual([])
  })
})

describe('OpenAiResponsesMessageConverter.toAiSdkTools', () => {
  it('builds a ToolSet from function tools and skips non-function tools', () => {
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          { type: 'function', name: 'get_weather', parameters: { type: 'object', properties: {} }, strict: false },
          { type: 'web_search_preview' }
        ] as ResponsesCreateParams['tools']
      })
    )
    expect(Object.keys(tools ?? {})).toEqual(['get_weather'])
  })

  it('returns undefined when there are no tools', () => {
    expect(converter.toAiSdkTools(params({}))).toBeUndefined()
  })
})

describe('OpenAiResponsesMessageConverter.extractStreamOptions', () => {
  it('maps Responses sampling params to common options', () => {
    expect(converter.extractStreamOptions(params({ max_output_tokens: 200, temperature: 0.3, top_p: 0.8 }))).toEqual({
      maxOutputTokens: 200,
      temperature: 0.3,
      topP: 0.8
    })
  })

  it.each(['auto', 'none', 'required'] as const)('forwards string tool_choice mode %s', (mode) => {
    expect(converter.extractStreamOptions(params({ tool_choice: mode })).toolChoice).toBe(mode)
  })

  it('forwards forced function tool_choice and ignores blank function names', () => {
    expect(
      converter.extractStreamOptions(params({ tool_choice: { type: 'function', name: 'lookup' } })).toolChoice
    ).toEqual({ type: 'tool', toolName: 'lookup' })
    expect(
      converter.extractStreamOptions(params({ tool_choice: { type: 'function', name: '   ' } })).toolChoice
    ).toBeUndefined()
  })

  it('resolves namespaced forced function tool_choice even before toAiSdkTools runs', () => {
    const freshConverter = new OpenAiResponsesMessageConverter()
    const request = params({
      tools: [
        { type: 'function', name: 'mcp__automation__js', parameters: null, strict: null },
        {
          type: 'namespace',
          name: 'mcp__automation',
          tools: [{ type: 'function', name: 'js', parameters: { type: 'object' } }]
        } as never
      ],
      tool_choice: { type: 'function', name: 'js', namespace: 'mcp__automation' } as never
    })

    expect(freshConverter.extractStreamOptions(request).toolChoice).toEqual({
      type: 'tool',
      toolName: 'mcp__automation__js__2'
    })
  })

  it('forwards allowed_tools mode and restricts activeTools to non-blank function entries', () => {
    const freshConverter = new OpenAiResponsesMessageConverter()
    const request = params({
      tools: [
        { type: 'function', name: 'lookup', parameters: null, strict: null },
        { type: 'function', name: 'mcp__automation__js', parameters: null, strict: null },
        {
          type: 'namespace',
          name: 'mcp__automation',
          tools: [{ type: 'function', name: 'js', parameters: { type: 'object' } }]
        } as never
      ],
      tool_choice: {
        type: 'allowed_tools',
        mode: 'required',
        tools: [
          { type: 'function', name: 'lookup' },
          { type: 'function', name: 'js', namespace: 'mcp__automation' },
          { type: 'function', name: 'lookup' },
          { type: 'function', name: '   ' },
          { type: 'web_search_preview' }
        ]
      }
    })

    expect(freshConverter.extractStreamOptions(request)).toMatchObject({
      toolChoice: 'required',
      activeTools: ['lookup', 'mcp__automation__js__2']
    })
  })

  it('ignores allowed_tools when it contains no client function tools', () => {
    const options = converter.extractStreamOptions(
      params({
        tool_choice: {
          type: 'allowed_tools',
          mode: 'required',
          tools: [{ type: 'web_search_preview' }]
        }
      })
    )
    expect(options.toolChoice).toBeUndefined()
    expect(options.activeTools).toBeUndefined()
  })
})

describe('OpenAiResponsesMessageConverter.toAiSdkTools blank names', () => {
  beforeEach(() => {
    mockMainLoggerService.warn.mockClear()
  })

  it('drops blank function names and warns once with original request locations', () => {
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          { type: 'web_search_preview' },
          { type: 'function', name: '', description: 'empty', parameters: null, strict: null },
          { type: 'function', name: 'lookup', parameters: null, strict: null },
          { type: 'function', name: '   ', description: 'spaces', parameters: null, strict: null },
          { type: 'function', name: 'clock', parameters: null, strict: null },
          { type: 'function', name: '\t\n', parameters: null, strict: null }
        ]
      })
    )

    expect.soft(Object.keys(tools ?? {})).toEqual(['lookup', 'clock'])
    expect
      .soft(mockMainLoggerService.warn)
      .toHaveBeenCalledExactlyOnceWith('Dropped tools with empty or whitespace-only names before provider request', {
        inputFormat: 'openai-responses',
        model: params({}).model,
        droppedTools: [
          { index: 1, path: 'tools[1].name', name: '', description: 'empty' },
          { index: 3, path: 'tools[3].name', name: '   ', description: 'spaces' },
          { index: 5, path: 'tools[5].name', name: '\t\n', description: undefined }
        ]
      })
  })

  it('drops entries whose name is not a string (missing/null)', () => {
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          { type: 'function', name: undefined, parameters: null, strict: null },
          { type: 'function', name: 'lookup', parameters: null, strict: null },
          { type: 'function', name: null, parameters: null, strict: null }
        ] as unknown as ResponsesCreateParams['tools']
      })
    )

    expect(Object.keys(tools ?? {})).toEqual(['lookup'])
    expect(mockMainLoggerService.warn).toHaveBeenCalledExactlyOnceWith(
      'Dropped tools with empty or whitespace-only names before provider request',
      {
        inputFormat: 'openai-responses',
        model: params({}).model,
        droppedTools: [
          { index: 0, path: 'tools[0].name', name: undefined, description: undefined },
          { index: 2, path: 'tools[2].name', name: null, description: undefined }
        ]
      }
    )
  })

  it('returns undefined when every function name is blank', () => {
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          { type: 'function', name: '', parameters: null, strict: null },
          { type: 'function', name: '   ', parameters: null, strict: null },
          { type: 'function', name: '\t\n', parameters: null, strict: null }
        ]
      })
    )

    expect.soft(tools).toBeUndefined()
    expect
      .soft(mockMainLoggerService.warn)
      .toHaveBeenCalledExactlyOnceWith('Dropped tools with empty or whitespace-only names before provider request', {
        inputFormat: 'openai-responses',
        model: params({}).model,
        droppedTools: [
          { index: 0, path: 'tools[0].name', name: '', description: undefined },
          { index: 1, path: 'tools[1].name', name: '   ', description: undefined },
          { index: 2, path: 'tools[2].name', name: '\t\n', description: undefined }
        ]
      })
  })

  it('preserves retained tool names and definitions while filtering blank entries', () => {
    const schema = { type: 'object' as const, properties: { city: { type: 'string' } }, required: ['city'] }
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          { type: 'function', name: ' lookup ', description: 'Find a city', parameters: schema, strict: false },
          { type: 'function', name: '', parameters: null, strict: null },
          {
            type: 'function',
            name: 'clock',
            description: 'Read the clock',
            parameters: { type: 'object', properties: {} },
            strict: true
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

  it.each([undefined, [], [{ type: 'function' as const, name: 'lookup', parameters: null, strict: null }]])(
    'does not warn when no names are dropped (%j)',
    (tools) => {
      const result = converter.toAiSdkTools(params({ tools }))
      expect(result ? Object.keys(result) : undefined).toEqual(tools?.length ? ['lookup'] : undefined)
      expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
    }
  )

  it.each([
    { namespace: 'mcp__company_github_enterprise', name: 'list_pull_request_review_comments' },
    { namespace: 'mcp__company.github', name: 'list_issues' },
    { name: 'mcp__company_github_enterprise__list_pull_request_review_comments' }
  ])('uses one Chat-compatible name for $name and restores the caller identity', (identity) => {
    const converter = new OpenAiResponsesMessageConverter(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    const fn = { type: 'function' as const, name: identity.name, parameters: null, strict: false }
    const request = params({
      tools: ['namespace' in identity ? ({ type: 'namespace', name: identity.namespace, tools: [fn] } as never) : fn],
      input: [{ type: 'function_call', ...identity, call_id: 'call_1', arguments: '{}' }],
      tool_choice: { type: 'function', ...identity }
    })
    const [wireName] = Object.keys(converter.toAiSdkTools(request) ?? {})
    expect(wireName).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(converter.extractStreamOptions(request).toolChoice).toEqual({ type: 'tool', toolName: wireName })
    const allowed = converter.extractStreamOptions({
      ...request,
      tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', ...identity }] }
    })
    expect(allowed.activeTools).toEqual([wireName])
    expect(converter.toUIMessages(request)[0].parts[0]).toMatchObject({ toolName: wireName })
    expect(converter.resolveClientToolCall(wireName)).toEqual(identity)
    const native = new OpenAiResponsesMessageConverter(ENDPOINT_TYPE.OPENAI_RESPONSES)
    expect(Object.keys(native.toAiSdkTools(request) ?? {})).toEqual([
      'namespace' in identity ? `${identity.namespace}__${identity.name}` : identity.name
    ])
  })

  it('flattens Responses namespace tools, avoids collisions, and maps namespaced history round-trip', () => {
    const schema = { type: 'object' as const, properties: { code: { type: 'string' } }, required: ['code'] }
    const request = params({
      tools: [
        {
          type: 'function',
          name: 'mcp__automation__js',
          description: 'Top-level colliding tool',
          strict: false,
          parameters: schema
        },
        {
          type: 'namespace',
          name: 'mcp__automation',
          description: 'Tools in the mcp__automation namespace.',
          tools: [
            { type: 'function', name: 'js', description: 'Run JS', strict: false, parameters: schema },
            { type: 'function', name: 'reset', description: 'Reset REPL', parameters: { type: 'object' } }
          ]
        } as never
      ],
      input: [
        {
          type: 'function_call',
          call_id: 'call_ns_1',
          name: 'js',
          namespace: 'mcp__automation',
          arguments: '{"code":"1+1"}'
        } as never,
        {
          type: 'function_call_output',
          call_id: 'call_ns_1',
          output: '2'
        }
      ]
    })

    const uiMessages = converter.toUIMessages(request)
    expect(uiMessages[0]?.parts[0]).toMatchObject({
      type: 'dynamic-tool',
      toolName: 'mcp__automation__js__2',
      toolCallId: 'call_ns_1',
      state: 'output-available',
      input: { code: '1+1' },
      output: '2'
    })

    const aiTools = converter.toAiSdkTools(request)
    expect(Object.keys(aiTools ?? {})).toEqual([
      'mcp__automation__js',
      'mcp__automation__js__2',
      'mcp__automation__reset'
    ])
    expect(converter.resolveClientToolCall('mcp__automation__js')).toEqual({ name: 'mcp__automation__js' })
    expect(converter.resolveClientToolCall('mcp__automation__js__2')).toEqual({
      name: 'js',
      namespace: 'mcp__automation'
    })
    expect(converter.resolveClientToolCall('mcp__automation__reset')).toEqual({
      name: 'reset',
      namespace: 'mcp__automation'
    })
  })

  it('forwards tool_choice, parallel_tool_calls, and reasoning.summary in stream and provider options', () => {
    const converter = new OpenAiResponsesMessageConverter()
    expect(
      converter.extractStreamOptions({
        model: 'openai:gpt-5.6',
        input: 'hi',
        tool_choice: { type: 'function', name: 'search_docs' }
      }).toolChoice
    ).toEqual({ type: 'tool', toolName: 'search_docs' })

    expect(
      converter.extractStreamOptions({
        model: 'openai:gpt-5.6',
        input: 'hi',
        tool_choice: 'required'
      }).toolChoice
    ).toBe('required')

    const provider = {
      id: 'openai',
      name: 'OpenAI',
      apiKeys: [],
      authType: 'api-key',
      reportsActualCost: false,
      settings: {},
      isEnabled: true
    } as Parameters<OpenAiResponsesMessageConverter['extractProviderOptions']>[0]
    const model = {
      id: 'openai::gpt-5.6',
      providerId: 'openai',
      apiModelId: 'gpt-5.6',
      name: 'gpt-5.6',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    } as Parameters<OpenAiResponsesMessageConverter['extractProviderOptions']>[1]

    expect(
      converter.extractProviderOptions(provider, model, {
        model: 'openai:gpt-5.6',
        input: 'hi',
        reasoning: { summary: 'detailed' },
        parallel_tool_calls: false
      })
    ).toMatchObject({
      openai: { reasoningSummary: 'detailed', parallelToolCalls: false }
    })
  })
})
