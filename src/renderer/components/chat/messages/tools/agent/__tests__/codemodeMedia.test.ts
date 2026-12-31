import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { isInlineResultToolPart } from '../../../blocks/messagePartLayouts'
import { extractCodemodeMedia, hasCodemodeMedia, isCodemodeMediaResultPart } from '../codemodeMedia'

describe('codemodeMedia', () => {
  it('extracts images, audio, video links, embedded resources, resource links, and clean text while downgrading SVG safely', () => {
    const extracted = extractCodemodeMedia({
      content: [
        { type: 'text', text: 'WeChat channel ready.' },
        { type: 'image', data: 'UE5H', mimeType: 'image/png' },
        { type: 'image', data: 'PHN2Zy8+', mimeType: 'image/svg+xml' },
        { type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' },
        {
          type: 'resource',
          resource: { uri: 'file:///tmp/report.pdf', mimeType: 'application/pdf', blob: 'JVBERi0xLjQ=' }
        },
        {
          type: 'resource_link',
          uri: 'https://example.com/demo.mp4',
          name: 'demo.mp4',
          mimeType: 'video/mp4'
        },
        {
          type: 'resource_link',
          uri: 'https://example.com/spec',
          name: 'API Spec',
          description: 'Reference document'
        },
        {
          type: 'content',
          content: { type: 'image', data: 'QUNQ', mimeType: 'image/webp' }
        }
      ],
      isError: false
    })

    expect(hasCodemodeMedia(extracted)).toBe(true)
    expect(extracted.contentText).toBe('WeChat channel ready.')
    expect(extracted.images).toEqual(['data:image/png;base64,UE5H', 'data:image/webp;base64,QUNQ'])
    expect(extracted.audios).toEqual([{ data: 'UklGRg==', mimeType: 'audio/wav' }])
    expect(extracted.videos).toEqual([{ url: 'https://example.com/demo.mp4', mimeType: 'video/mp4', name: 'demo.mp4' }])
    expect(extracted.resources).toEqual([
      { uri: 'inline:image.svg', mimeType: 'image/svg+xml', blob: 'PHN2Zy8+', filename: 'image.svg' },
      { uri: 'file:///tmp/report.pdf', mimeType: 'application/pdf', blob: 'JVBERi0xLjQ=', filename: 'report.pdf' }
    ])
    expect(extracted.resourceLinks).toEqual([
      { uri: 'https://example.com/spec', name: 'API Spec', description: 'Reference document' }
    ])
  })

  it('ignores errored or plain structured outputs', () => {
    expect(
      hasCodemodeMedia(
        extractCodemodeMedia({
          content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png' }],
          isError: true
        })
      )
    ).toBe(false)
    expect(hasCodemodeMedia(extractCodemodeMedia({ result: { count: 42 }, logs: ['ok'] }))).toBe(false)
  })

  it('promotes codemode parts with media (live or deferred) out of collapsed process groups but keeps text-only codemode grouped', () => {
    const makeCodemodePart = (output: unknown) =>
      ({
        type: 'dynamic-tool',
        toolName: 'mcp__cherry_studio__codemode',
        toolCallId: 'call-1',
        state: 'output-available',
        input: { code: 'return 1' },
        output,
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'custom',
              customType: 'cherry:meta',
              payload: { toolName: 'codemode', input: { code: 'return 1' } },
              fallback: { kind: 'generic', name: 'codemode', title: 'codemode', category: 'other' }
            }
          }
        }
      }) as unknown as CherryMessagePart

    const withQr = makeCodemodePart({
      content: [
        { type: 'text', text: 'Scan QR' },
        { type: 'image', data: 'UE5H', mimeType: 'image/png' }
      ]
    })
    expect(isCodemodeMediaResultPart(withQr)).toBe(true)
    expect(isInlineResultToolPart(withQr)).toBe(true)

    const withAudio = makeCodemodePart({
      content: [{ type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' }]
    })
    expect(isCodemodeMediaResultPart(withAudio)).toBe(true)
    expect(isInlineResultToolPart(withAudio)).toBe(true)

    const deferredWithMedia = makeCodemodePart({
      $deferredToolResult: { topicId: 'topic-1', messageId: 'msg-1', toolCallId: 'call-1' },
      hasToolMedia: true
    })
    expect(isCodemodeMediaResultPart(deferredWithMedia)).toBe(true)
    expect(isInlineResultToolPart(deferredWithMedia)).toBe(true)

    const textOnly = makeCodemodePart({
      content: [{ type: 'text', text: 'just text' }]
    })
    expect(isCodemodeMediaResultPart(textOnly)).toBe(false)
    expect(isInlineResultToolPart(textOnly)).toBe(false)
  })
})
