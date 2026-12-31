import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { isInlineResultToolPart } from '../../../blocks/messagePartLayouts'
import { extractMcpResultMedia, hasMcpResultMedia, isMcpMediaResultPart } from '../mcpResultMedia'

describe('mcpResultMedia', () => {
  it('extracts images, audio, video links, embedded resources, resource links, and clean text while downgrading SVG safely', () => {
    const extracted = extractMcpResultMedia({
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

    expect(hasMcpResultMedia(extracted)).toBe(true)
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
      hasMcpResultMedia(
        extractMcpResultMedia({
          content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png' }],
          isError: true
        })
      )
    ).toBe(false)
    expect(hasMcpResultMedia(extractMcpResultMedia({ result: { count: 42 }, logs: ['ok'] }))).toBe(false)
  })

  it('promotes any MCP tool, tool_invoke, or codemode part returning media while keeping text-only tools and SVG Read grouped', () => {
    const externalMcpImage = {
      type: 'dynamic-tool',
      toolName: 'mcp__charts__render',
      toolCallId: 'call-mcp-img',
      state: 'output-available',
      input: { title: 'Revenue' },
      output: {
        content: [
          { type: 'text', text: 'Chart rendered' },
          { type: 'image', data: 'UE5H', mimeType: 'image/png' }
        ]
      }
    } as unknown as CherryMessagePart
    expect(isMcpMediaResultPart(externalMcpImage)).toBe(true)
    expect(isInlineResultToolPart(externalMcpImage)).toBe(true)

    const toolInvokeAudio = {
      type: 'dynamic-tool',
      toolName: 'mcp__cherry_studio__tool_invoke',
      toolCallId: 'call-invoke-audio',
      state: 'output-available',
      input: { name: 'ext_tts__speak', arguments: { text: 'hello' } },
      output: {
        content: [{ type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' }]
      },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'custom',
            customType: 'cherry:meta',
            payload: { toolName: 'tool_invoke', input: { name: 'ext_tts__speak' } },
            fallback: { kind: 'generic', name: 'tool_invoke', title: 'tool_invoke', category: 'other' }
          }
        }
      }
    } as unknown as CherryMessagePart
    expect(isMcpMediaResultPart(toolInvokeAudio)).toBe(true)
    expect(isInlineResultToolPart(toolInvokeAudio)).toBe(true)

    const codemodeDeferredMedia = {
      type: 'dynamic-tool',
      toolName: 'mcp__cherry_studio__codemode',
      toolCallId: 'call-codemode-def',
      state: 'output-available',
      input: { code: 'return 1' },
      output: {
        $deferredToolResult: { topicId: 'topic-1', messageId: 'msg-1', toolCallId: 'call-codemode-def' },
        hasToolMedia: true
      },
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
    } as unknown as CherryMessagePart
    expect(isMcpMediaResultPart(codemodeDeferredMedia)).toBe(true)
    expect(isInlineResultToolPart(codemodeDeferredMedia)).toBe(true)

    const textOnlyMcp = {
      type: 'dynamic-tool',
      toolName: 'mcp__notes__list',
      toolCallId: 'call-mcp-txt',
      state: 'output-available',
      input: {},
      output: { content: [{ type: 'text', text: 'only text' }] }
    } as unknown as CherryMessagePart
    expect(isMcpMediaResultPart(textOnlyMcp)).toBe(false)
    expect(isInlineResultToolPart(textOnlyMcp)).toBe(false)

    // Built-in Read retains its own SVG path-only rule via isReadImageResultPart.
    const svgRead = {
      type: 'dynamic-tool',
      toolName: 'Read',
      toolCallId: 'call-read-svg',
      state: 'output-available',
      input: { file_path: '/workspace/icon.svg' },
      output: { content: [{ type: 'image', data: 'PHN2Zz4=', mimeType: 'image/svg+xml' }] }
    } as unknown as CherryMessagePart
    expect(isMcpMediaResultPart(svgRead)).toBe(false)
    expect(isInlineResultToolPart(svgRead)).toBe(false)
  })
})
