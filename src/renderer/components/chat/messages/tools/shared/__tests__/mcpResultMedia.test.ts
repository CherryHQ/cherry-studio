import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { isInlineResultToolPart } from '../../../blocks/messagePartLayouts'
import {
  extractMcpResultMedia,
  extractProcessGroupFilmstripMedia,
  filterFilmstripMcpResultMedia,
  filterPromotedMcpResultMedia,
  filterRemainingMcpResultMedia,
  hasMcpResultMedia,
  hasPromotedMcpResultMedia,
  isMcpMediaResultPart
} from '../mcpResultMedia'

describe('mcpResultMedia', () => {
  it('extracts images, audio, video links, embedded resources, resource links, audience, and clean text while downgrading SVG safely', () => {
    const extracted = extractMcpResultMedia({
      content: [
        { type: 'text', text: 'WeChat channel ready.' },
        { type: 'image', data: 'UE5H', mimeType: 'image/png', annotations: { audience: ['user'] } },
        { type: 'image', data: 'QVNTSVNU', mimeType: 'image/png', annotations: { audience: ['assistant'] } },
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
          mimeType: 'video/mp4',
          annotations: { audience: ['user', 'assistant'] }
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
    expect(extracted.images).toEqual([
      { src: 'data:image/png;base64,UE5H', audience: 'user' },
      { src: 'data:image/png;base64,QVNTSVNU', audience: 'assistant' },
      { src: 'data:image/webp;base64,QUNQ', audience: 'default' }
    ])
    expect(extracted.audios).toEqual([{ data: 'UklGRg==', mimeType: 'audio/wav', audience: 'default' }])
    expect(extracted.videos).toEqual([
      { url: 'https://example.com/demo.mp4', mimeType: 'video/mp4', name: 'demo.mp4', audience: 'user' }
    ])
    expect(extracted.resources).toEqual([
      {
        uri: 'inline:image.svg',
        mimeType: 'image/svg+xml',
        blob: 'PHN2Zy8+',
        filename: 'image.svg',
        audience: 'default'
      },
      {
        uri: 'file:///tmp/report.pdf',
        mimeType: 'application/pdf',
        blob: 'JVBERi0xLjQ=',
        filename: 'report.pdf',
        audience: 'default'
      }
    ])
    expect(extracted.resourceLinks).toEqual([
      { uri: 'https://example.com/spec', name: 'API Spec', description: 'Reference document', audience: 'default' }
    ])

    // Promoted filter selects only visual/playable blocks explicitly tagged for `'user'`.
    const promoted = filterPromotedMcpResultMedia(extracted)
    expect(hasPromotedMcpResultMedia(extracted)).toBe(true)
    expect(promoted.images).toEqual([{ src: 'data:image/png;base64,UE5H', audience: 'user' }])
    expect(promoted.videos).toHaveLength(1)
    expect(promoted.audios).toEqual([])
    expect(promoted.resources).toEqual([])
    expect(promoted.resourceLinks).toEqual([])

    // Remaining filter keeps everything not promoted so expanded tool bodies avoid duplicates.
    const remaining = filterRemainingMcpResultMedia(extracted)
    expect(remaining.images).toEqual([
      { src: 'data:image/png;base64,QVNTSVNU', audience: 'assistant' },
      { src: 'data:image/webp;base64,QUNQ', audience: 'default' }
    ])
    expect(remaining.audios).toHaveLength(1)
    expect(remaining.videos).toEqual([])
    expect(remaining.resources).toHaveLength(2)
    expect(remaining.resourceLinks).toHaveLength(1)

    // Filmstrip filter excludes assistant-only observations and plain resources/resource_links.
    const filmstrip = filterFilmstripMcpResultMedia(extracted)
    expect(filmstrip.images).toEqual([
      { src: 'data:image/png;base64,UE5H', audience: 'user' },
      { src: 'data:image/webp;base64,QUNQ', audience: 'default' }
    ])
    expect(filmstrip.audios).toHaveLength(1)
    expect(filmstrip.videos).toHaveLength(1)
    expect(filmstrip.resources).toEqual([])
    expect(filmstrip.resourceLinks).toEqual([])
  })

  it('ignores errored or plain structured outputs', () => {
    expect(
      hasMcpResultMedia(
        extractMcpResultMedia({
          content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png', annotations: { audience: ['user'] } }],
          isError: true
        })
      )
    ).toBe(false)
    expect(hasMcpResultMedia(extractMcpResultMedia({ result: { count: 42 }, logs: ['ok'] }))).toBe(false)
  })

  it('promotes only user-audience visual/playable MCP parts while folding unannotated, assistant-only, and resource parts into process groups', () => {
    const userChartImage = {
      type: 'dynamic-tool',
      toolName: 'mcp__charts__render',
      toolCallId: 'call-mcp-user-img',
      state: 'output-available',
      input: { title: 'Revenue' },
      output: {
        content: [
          { type: 'text', text: 'Chart rendered' },
          { type: 'image', data: 'UE5H', mimeType: 'image/png', annotations: { audience: ['user'] } }
        ]
      }
    } as unknown as CherryMessagePart
    expect(isMcpMediaResultPart(userChartImage)).toBe(true)
    expect(isInlineResultToolPart(userChartImage)).toBe(true)

    const userToolInvokeAudio = {
      type: 'dynamic-tool',
      toolName: 'mcp__cherry_studio__tool_invoke',
      toolCallId: 'call-invoke-audio',
      state: 'output-available',
      input: { name: 'ext_tts__speak', arguments: { text: 'hello' } },
      output: {
        content: [{ type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav', annotations: { audience: ['user'] } }]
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
    expect(isMcpMediaResultPart(userToolInvokeAudio)).toBe(true)
    expect(isInlineResultToolPart(userToolInvokeAudio)).toBe(true)

    // Unannotated screenshots (e.g. Playwright / Computer Use) stay folded in the process group instead of fragmenting it.
    const unannotatedScreenshot = {
      type: 'dynamic-tool',
      toolName: 'mcp__playwright__screenshot',
      toolCallId: 'call-shot-1',
      state: 'output-available',
      input: {},
      output: { content: [{ type: 'image', data: 'U0hPVA==', mimeType: 'image/png' }] }
    } as unknown as CherryMessagePart
    expect(isMcpMediaResultPart(unannotatedScreenshot)).toBe(false)
    expect(isInlineResultToolPart(unannotatedScreenshot)).toBe(false)

    // Assistant-only screenshots stay folded and are also excluded from the collapsed filmstrip.
    const assistantOnlyScreenshot = {
      type: 'dynamic-tool',
      toolName: 'mcp__playwright__screenshot',
      toolCallId: 'call-shot-2',
      state: 'output-available',
      input: {},
      output: {
        content: [{ type: 'image', data: 'QVNTSVNU', mimeType: 'image/png', annotations: { audience: ['assistant'] } }]
      }
    } as unknown as CherryMessagePart
    expect(isMcpMediaResultPart(assistantOnlyScreenshot)).toBe(false)
    expect(isInlineResultToolPart(assistantOnlyScreenshot)).toBe(false)

    // Plain resources and resource links never break out of process groups even with audience: ['user'].
    const userResource = {
      type: 'dynamic-tool',
      toolName: 'mcp__docs__export',
      toolCallId: 'call-resource',
      state: 'output-available',
      input: {},
      output: {
        content: [
          {
            type: 'resource',
            annotations: { audience: ['user'] },
            resource: { uri: 'file:///tmp/report.pdf', mimeType: 'application/pdf', blob: 'JVBERg==' }
          }
        ]
      }
    } as unknown as CherryMessagePart
    expect(isMcpMediaResultPart(userResource)).toBe(false)
    expect(isInlineResultToolPart(userResource)).toBe(false)

    // Deferred media stays in the process group and hydrates lazily in the group filmstrip.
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
    expect(isMcpMediaResultPart(codemodeDeferredMedia)).toBe(false)

    const strip = extractProcessGroupFilmstripMedia([
      unannotatedScreenshot,
      assistantOnlyScreenshot,
      userResource,
      codemodeDeferredMedia
    ])
    expect(strip.images).toEqual(['data:image/png;base64,U0hPVA=='])
    expect(strip.deferredRefs).toEqual([{ topicId: 'topic-1', messageId: 'msg-1', toolCallId: 'call-codemode-def' }])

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

  it('extracts projected cherry-media tool-result blob URLs and drops inline base64 payloads when preview is truncated', () => {
    const projectedOutput = {
      content: [
        { type: 'text', text: 'Truncated text excerpt...' },
        {
          type: 'resource_link',
          uri: 'cherry-media://tool-result/t/m/c/blob/0',
          name: 'audio',
          mimeType: 'audio/wav',
          annotations: { audience: ['user'] }
        },
        {
          type: 'resource_link',
          uri: 'cherry-media://tool-result/t/m/c/blob/1',
          name: 'demo.mp4',
          mimeType: 'video/mp4'
        },
        {
          type: 'resource_link',
          uri: 'cherry-media://tool-result/t/m/c/blob/2',
          name: 'report.pdf',
          mimeType: 'application/pdf'
        },
        {
          type: 'resource_link',
          uri: 'cherry-media://tool-result/t/m/c/0',
          name: 'image',
          mimeType: 'image/svg+xml'
        },
        // Unprojected inline base64 payloads must be rejected when truncated: true so corrupted bytes never render.
        { type: 'audio', data: 'TRUNCATED_WAV', mimeType: 'audio/wav' },
        {
          type: 'resource',
          resource: { uri: 'file:///tmp/cut.pdf', mimeType: 'application/pdf', blob: 'TRUNCATED_PDF' }
        }
      ]
    }

    const extracted = extractMcpResultMedia(projectedOutput, { truncated: true })
    expect(extracted.audios).toEqual([
      { url: 'cherry-media://tool-result/t/m/c/blob/0', mimeType: 'audio/wav', audience: 'user' }
    ])
    expect(extracted.videos).toEqual([
      { url: 'cherry-media://tool-result/t/m/c/blob/1', mimeType: 'video/mp4', name: 'demo.mp4', audience: 'default' }
    ])
    expect(extracted.resources).toEqual([
      {
        uri: 'cherry-media://tool-result/t/m/c/blob/2',
        url: 'cherry-media://tool-result/t/m/c/blob/2',
        mimeType: 'application/pdf',
        filename: 'report.pdf',
        audience: 'default'
      },
      {
        uri: 'cherry-media://tool-result/t/m/c/0',
        url: 'cherry-media://tool-result/t/m/c/0',
        mimeType: 'image/svg+xml',
        filename: 'resource.svg',
        audience: 'default'
      }
    ])
  })
})
