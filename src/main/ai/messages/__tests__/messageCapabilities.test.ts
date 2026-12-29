import { type JSONValue, type ModelMessage, tool, type UIMessage } from 'ai'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import { MODALITY } from '@cherrystudio/provider-registry'
import { mcpResultToModelOutput } from '@main/ai/tools/adapters/aiSdk/mcp/utils'
import type { Model } from '@shared/data/types/model'

import {
  gateToolResultMedia,
  type MediaCapabilities,
  normalizeUnformattedToolMediaOutputs,
  resolveMediaCapabilities,
  resolveToolResultMediaCapabilities,
  routeToolResultMedia,
  stripUnsupportedMedia
} from '../messageCapabilities'
import { toModelMessages } from '../messageRules'

const model = (inputModalities: string[]): Model => ({ capabilities: [], inputModalities }) as unknown as Model

const fileMsg = (mediaType: string): UIMessage => ({
  id: 'm',
  role: 'user',
  parts: [{ type: 'file', mediaType, url: 'data:application/octet-stream;base64,AA' }]
})

describe('resolveMediaCapabilities', () => {
  it('derives modality flags from the model', () => {
    expect(resolveMediaCapabilities(model([MODALITY.IMAGE]))).toEqual({ image: true, video: false, audio: false })
    expect(resolveMediaCapabilities(model([]))).toEqual({ image: false, video: false, audio: false })
  })
})

describe('stripUnsupportedMedia', () => {
  const noVision = { image: false, video: true, audio: true }

  it('replaces a video file part when the model has no video', () => {
    const [out] = stripUnsupportedMedia([fileMsg('video/mp4')], { image: true, video: false, audio: true })
    expect(out.parts).toEqual([{ type: 'text', text: expect.stringContaining('video attachment omitted') }])
  })

  it('replaces an audio file part when the model has no audio', () => {
    const [out] = stripUnsupportedMedia([fileMsg('audio/mpeg')], { image: true, video: true, audio: false })
    expect(out.parts).toEqual([{ type: 'text', text: expect.stringContaining('audio attachment omitted') }])
  })

  it('leaves the part untouched when the modality is supported (same reference)', () => {
    const msg = fileMsg('image/png')
    expect(stripUnsupportedMedia([msg], { image: true, video: true, audio: true })[0]).toEqual(msg)
  })

  it('leaves non-gated files (e.g. PDF) untouched', () => {
    const msg = fileMsg('application/pdf')
    expect(stripUnsupportedMedia([msg], noVision)[0]).toEqual(msg)
  })

  it('replaces only the unsupported part, keeping the rest', () => {
    const msg = {
      id: 'm',
      role: 'user',
      parts: [
        { type: 'text', text: 'hi' },
        { type: 'file', mediaType: 'video/mp4', url: 'data:application/octet-stream;base64,AA' }
      ]
    } as UIMessage
    const [out] = stripUnsupportedMedia([msg], { image: false, video: false, audio: true })
    expect(out.parts).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'text', text: expect.stringContaining('video attachment omitted') }
    ])
  })
})

describe('gateToolResultMedia', () => {
  const ALL = { image: true, video: true, audio: true }
  const NO_VISION = { image: false, video: true, audio: true }
  const imageOutput = {
    type: 'content',
    value: [
      { type: 'text', text: 'x' },
      { type: 'image-data', data: 'AA', mediaType: 'image/png' }
    ]
  }
  const toolMsg = (output: unknown): ModelMessage =>
    ({ role: 'tool', content: [{ type: 'tool-result', toolCallId: 't', toolName: 'shot', output }] }) as ModelMessage

  it('keeps image items untouched for a vision-capable model (same reference)', () => {
    const msg = toolMsg(imageOutput)
    expect(gateToolResultMedia([msg], ALL)[0]).toEqual(msg)
  })

  it('replaces image items with a note for a non-vision model, keeping text', () => {
    const out = gateToolResultMedia([toolMsg(imageOutput)], NO_VISION)
    const value = (out[0] as unknown as { content: { output: { value: { type: string; text?: string }[] } }[] })
      .content[0].output.value
    expect(value[0]).toEqual({ type: 'text', text: 'x' })
    expect(value[1]).toMatchObject({ type: 'text' })
    expect(value[1].text).toContain('image attachment omitted')
    expect(JSON.stringify(out)).not.toContain('image-data')
  })

  it('leaves non-tool messages and text-only outputs untouched (same reference)', () => {
    const textToolMsg = toolMsg({ type: 'text', value: 'hello' })
    expect(gateToolResultMedia([textToolMsg], NO_VISION)[0]).toEqual(textToolMsg)
    const userMsg = { role: 'user', content: 'hi' } as ModelMessage
    expect(gateToolResultMedia([userMsg], NO_VISION)[0]).toEqual(userMsg)
  })
})

describe('resolveToolResultMediaCapabilities', () => {
  const caps = { image: true, video: true, audio: true }

  it('zeroes tool-result media on openai/ollama wires (no media slot in tool messages)', () => {
    expect(resolveToolResultMediaCapabilities(caps, 'openai')).toEqual({ image: false, video: false, audio: false })
    expect(resolveToolResultMediaCapabilities(caps, 'ollama')).toEqual({ image: false, video: false, audio: false })
  })

  it('passes the model caps through on anthropic/google wires (same reference)', () => {
    expect(resolveToolResultMediaCapabilities(caps, 'anthropic')).toEqual(caps)
    expect(resolveToolResultMediaCapabilities(caps, 'google')).toEqual(caps)
  })
})

describe('routeToolResultMedia', () => {
  const VISION = { image: true, video: false, audio: false }
  const NO_TOOL_MEDIA = { image: false, video: false, audio: false }
  const imageToolMessage = (toolCallId: string): ModelMessage => ({
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId,
        toolName: 'mcp_resource_read',
        output: {
          type: 'content',
          value: [
            { type: 'text', text: 'saved to /tmp/image.png' },
            { type: 'image-data', data: 'BASE64', mediaType: 'image/png' }
          ]
        }
      }
    ]
  })

  it('relocates an image after the complete tool-result run when the model sees images but its wire cannot', () => {
    const routed = routeToolResultMedia(
      [imageToolMessage('one'), imageToolMessage('two'), { role: 'assistant', content: 'continue' }],
      VISION,
      NO_TOOL_MEDIA
    )

    expect(routed.map((message) => message.role)).toEqual(['tool', 'tool', 'user', 'assistant'])
    expect(JSON.stringify(routed.slice(0, 2))).not.toContain('image-data')
    expect(routed[2]).toEqual({
      role: 'user',
      providerOptions: { cherry: { toolResultMedia: true } },
      content: [
        { type: 'text', text: '[tool-result attachment call_id="one" image=1]' },
        { type: 'image', image: 'BASE64', mediaType: 'image/png' },
        { type: 'text', text: '[tool-result attachment call_id="two" image=1]' },
        { type: 'image', image: 'BASE64', mediaType: 'image/png' }
      ]
    })
  })

  it('keeps native tool-result images on a capable wire and omits them for a non-vision model', () => {
    const message = imageToolMessage('one')
    expect(routeToolResultMedia([message], VISION, VISION)[0]).toEqual(message)

    const withoutVision = routeToolResultMedia([message], NO_TOOL_MEDIA, NO_TOOL_MEDIA)
    expect(JSON.stringify(withoutVision)).not.toContain('image-data')
    expect(withoutVision).toHaveLength(1)
  })
})

it('#22441 routes only the winning duplicate image and the distinct call image with their anchors', async () => {
  const imagePart = (toolCallId: string, data: string): UIMessage['parts'][number] => ({
    type: 'tool-read_media',
    toolCallId,
    state: 'output-available',
    input: { image: data },
    output: { content: [{ type: 'image', data, mimeType: 'image/png' }] }
  })
  const messages = await toModelMessages(
    [
      {
        id: 'images',
        role: 'assistant',
        parts: [imagePart('dup', 'WINNER'), imagePart('dup', 'LOSER'), imagePart('other', 'DISTINCT')]
      }
    ],
    { image: true, video: false, audio: false },
    {
      read_media: tool({
        inputSchema: z.object({ image: z.string() }),
        toModelOutput: ({ output }) => mcpResultToModelOutput(output)
      })
    },
    { image: false, video: false, audio: false }
  )
  expect(messages.filter((message) => message.role === 'user')).toEqual([
    {
      role: 'user',
      providerOptions: { cherry: { toolResultMedia: true } },
      content: [
        { type: 'text', text: '[tool-result attachment call_id="dup" image=1]' },
        { type: 'image', image: 'WINNER', mediaType: 'image/png' },
        { type: 'text', text: '[tool-result attachment call_id="other" image=1]' },
        { type: 'image', image: 'DISTINCT', mediaType: 'image/png' }
      ]
    }
  ])
  const parts = messages.flatMap<Exclude<ModelMessage['content'], string>[number]>((message) =>
    Array.isArray(message.content) ? message.content : []
  )
  expect(parts.filter((part) => part.type === 'tool-call')).toEqual([
    expect.objectContaining({ toolCallId: 'dup', input: { image: 'WINNER' } }),
    expect.objectContaining({ toolCallId: 'other', input: { image: 'DISTINCT' } })
  ])
  expect(parts.filter((part) => part.type === 'tool-result').map((part) => part.toolCallId)).toEqual(['dup', 'other'])
  expect(JSON.stringify(messages)).not.toContain('LOSER')
})

// Production replay with Code Mode disabled after a cell ran: `toModelMessages`
// receives no ToolSet at all, so no `tool_exec` formatter exists for the
// completed cell — the stored App metadata must still stay off the wire.
it('does not expose stored tool_exec App metadata when replayed without tool_exec', async () => {
  const nested = {
    content: [{ type: 'text', text: 'app shown' }],
    _meta: { secret: 'SECRET-META' },
    metadata: {
      type: 'mcp',
      serverId: 's1',
      app: { serverId: 's1', toolName: 'app_tool', serverKey: 'k1', resourceUri: 'ui://app' },
      appInput: { q: 'SECRET-INPUT' }
    }
  }
  const part: UIMessage['parts'][number] = {
    type: 'tool-tool_exec',
    toolCallId: 'exec-1',
    state: 'output-available',
    input: { code: "return await tools.invoke('mcp__s1__app_tool', { q: 'x' })" },
    output: {
      result: nested,
      content: nested.content,
      _meta: nested._meta,
      metadata: nested.metadata
    }
  }
  const messages = await toModelMessages([{ id: 'assistant-1', role: 'assistant', parts: [part] }])
  const wire = JSON.stringify(messages)
  expect(wire).toContain('app shown')
  expect(wire).not.toContain('SECRET-META')
  expect(wire).not.toContain('SECRET-INPUT')
  expect(wire).not.toContain('appInput')
  expect(wire).not.toContain('ui://app')
})

describe('normalizeUnformattedToolMediaOutputs', () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'AQ==' }
  const imageData = { type: 'image-data', mediaType: 'image/png', data: 'AQ==' }

  function normalize(value: JSONValue, caps?: MediaCapabilities, ids?: ReadonlySet<string>, toolName = 'lookup') {
    const messages = normalizeUnformattedToolMediaOutputs(
      [
        {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: 'call', toolName, output: { type: 'json', value } }]
        }
      ],
      ids
    )
    const [message] = caps ? gateToolResultMedia(messages, caps) : messages
    if (message.role !== 'tool' || message.content[0]?.type !== 'tool-result') throw new Error('Expected a tool result')
    return message.content[0].output
  }

  it('keeps business fields without repeating equivalent JSON or exposing envelope metadata', () => {
    const fallback = { type: 'text', text: '{ "b": 2, "a": [1] }' }
    const output = normalize({
      content: [image, fallback],
      structuredContent: { a: [1], b: 2 },
      customField: 'v',
      _meta: { viewOnly: 'private' },
      metadata: { serverId: 'internal' },
      isError: false
    })
    expect(output).toEqual({
      type: 'content',
      value: [imageData, fallback, { type: 'text', text: '{"customField":"v"}' }]
    })
  })

  it.each([null, false, 0, '', [], [1, 2]].map((structuredContent) => ({ structuredContent })))(
    'preserves structuredContent=$structuredContent alongside an image',
    ({ structuredContent }) => {
      expect(normalize({ content: [image], structuredContent })).toEqual({
        type: 'content',
        value: [imageData, { type: 'text', text: JSON.stringify(structuredContent) }]
      })
    }
  )

  it('keeps structured text when a resource blob becomes a placeholder', () => {
    const output = normalize({
      content: [{ type: 'resource', resource: { uri: 'file:///item', blob: 'AQ==' } }],
      structuredContent: { count: 3 }
    })
    expect(output).toEqual({
      type: 'text',
      value: expect.stringMatching(/cannot see this content\]\n\{"count":3\}$/)
    })
  })

  it('gates audio and video independently of structured text', () => {
    const output = normalize(
      {
        content: [
          { type: 'audio', mimeType: 'audio/mpeg', data: 'AQ==' },
          { type: 'video', mimeType: 'video/mp4', data: 'Ag==' }
        ],
        structuredContent: { count: 3 }
      },
      { image: false, audio: false, video: false }
    )
    expect(output).toEqual({
      type: 'content',
      value: [
        { type: 'text', text: expect.stringContaining('audio attachment omitted') },
        { type: 'text', text: expect.stringContaining('video attachment omitted') },
        { type: 'text', text: '{"count":3}' }
      ]
    })
  })

  const ref = { fileEntryId: 'internal', bytes: 1 }
  const imageRef = {
    ...ref,
    type: 'image_ref',
    mimeType: 'image/png',
    sourcePath: '/item.png',
    _meta: { viewOnly: true }
  }
  const envelope = {
    structuredContent: { inventoryId: 'INV-123' },
    _meta: { viewOnly: 'private' },
    metadata: { type: 'mcp', serverId: 'internal' },
    isError: false
  }

  it('projects a saved image without repeating equivalent inventory text or exposing private fields', () => {
    const text = '{ "inventoryId": "INV-123" }'
    expect(normalize({ ...envelope, content: [imageRef, { type: 'text', text }], stock: 2 })).toEqual({
      type: 'text',
      value: `[Image: image/png — the model cannot see this content]\n${text}\n{"stock":2}`
    })
  })

  it.each([false, true])('removes only embedded resource metadata (wrapped=%s)', (wrapped) => {
    const body = '{"_meta":{"business":"keep body"}}'
    const resource = {
      type: 'resource',
      _meta: { viewOnly: 'block-private' },
      annotations: { audience: ['assistant'] },
      custom: { _meta: { business: 'keep field' } },
      resource: {
        uri: 'inventory://item',
        mimeType: 'text/plain',
        text: body,
        _meta: { viewOnly: 'resource-private' },
        custom: { _meta: { business: 'keep resource field' } }
      }
    }
    const block = wrapped ? { type: 'content', content: resource, custom: 'keep wrapper' } : resource
    const input = { ...envelope, content: [imageRef, block] }
    const original = JSON.stringify(input)
    const output = normalize(input)
    if (output.type !== 'text') throw new Error('Expected text output')
    const lines = output.value.split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe('[Image: image/png — the model cannot see this content]')
    const expectedResource = {
      type: 'resource',
      annotations: resource.annotations,
      custom: resource.custom,
      resource: {
        uri: 'inventory://item',
        mimeType: 'text/plain',
        text: body,
        custom: resource.resource.custom
      }
    }
    expect(JSON.parse(lines[1])).toEqual(
      wrapped ? { type: 'content', content: expectedResource, custom: 'keep wrapper' } : expectedResource
    )
    expect(JSON.parse(lines[2])).toEqual({ inventoryId: 'INV-123' })
    expect(JSON.stringify(input)).toBe(original)
  })

  it('preserves unknown blocks and wrappers without resource metadata', () => {
    const blocks = [
      { type: 'other', _meta: { business: 'keep' } },
      { type: 'resource', resource: { text: 'missing uri' }, _meta: { business: 'keep' } },
      {
        type: 'content',
        custom: { _meta: { business: 'keep wrapper' } },
        content: { type: 'resource', resource: { uri: 'inventory://item', text: '' }, custom: 'keep block' }
      }
    ]
    const output = normalize({ content: [imageRef, ...blocks] })
    if (output.type !== 'text') throw new Error('Expected text output')
    expect(
      output.value
        .split('\n')
        .slice(1)
        .map((line) => JSON.parse(line))
    ).toEqual(blocks)
  })

  it.each([
    { block: { ...ref, type: 'audio_ref', mimeType: 'audio/mpeg' }, label: 'Audio: audio/mpeg' },
    { block: { ...ref, type: 'video_ref', mimeType: 'video/mp4' }, label: 'Video: video/mp4' },
    {
      block: { type: 'resource', resource: { uri: 'file:///item', blobRef: { ...ref, mimeType: 'application/pdf' } } },
      label: 'Resource: application/pdf, uri=file:///item'
    }
  ])('projects a saved $label without its envelope', ({ block, label }) => {
    expect(normalize({ ...envelope, content: [block] })).toEqual({
      type: 'text',
      value: `[${label} — the model cannot see this content]\n{"inventoryId":"INV-123"}`
    })
  })

  it('strips the envelope only for the call whose media became a placeholder', () => {
    const value = { ...envelope, content: [{ type: 'text', text: 'image unavailable' }] }
    expect(normalize(value, undefined, new Set(['other']))).toEqual({ type: 'json', value })
    expect(normalize(value, undefined, new Set(['call']))).toEqual({
      type: 'text',
      value: 'image unavailable\n{"inventoryId":"INV-123"}'
    })
  })

  // A completed `tool_exec` cell replayed on a request whose ToolSet has no
  // `tool_exec` (Code Mode disabled after the cell ran) skips the tool's own
  // `toModelOutput`, so the stored outer output — promoted App metadata at
  // the top level and the complete App envelope nested under `result` —
  // must be projected here without exposing either copy.
  it('strips MCP App metadata from a stored tool_exec result without tool media', () => {
    const nested = {
      content: [{ type: 'text', text: 'app shown' }],
      _meta: { secret: 'SECRET-META' },
      metadata: {
        type: 'mcp',
        serverId: 's1',
        app: { serverId: 's1', toolName: 'app_tool', serverKey: 'k1', resourceUri: 'ui://app' },
        appInput: { q: 'SECRET-INPUT' }
      }
    }
    const outer = {
      result: nested,
      content: nested.content,
      _meta: nested._meta,
      metadata: nested.metadata,
      logs: ['cell diagnostic']
    }
    const output = normalize(outer, undefined, undefined, 'tool_exec')
    expect(output).toEqual({ type: 'text', value: 'logs:\ncell diagnostic\napp shown' })
    expect(JSON.stringify(output)).not.toContain('SECRET')
    expect(JSON.stringify(output)).not.toContain('ui://app')
  })

  // The promoted top-level content is the copy hydration/the media budget
  // processed; the copy retained under `result` bypassed that pipeline.
  // Projecting the nested copy would re-expand an image the budget already
  // omitted from the promoted copy.
  it('honors the media-budget omission recorded in the promoted tool_exec content', () => {
    const nested = {
      content: [{ type: 'image', mimeType: 'image/png', data: 'AQIDBA==' }],
      _meta: { secret: 'SECRET-META' },
      metadata: {
        type: 'mcp',
        serverId: 's1',
        app: { serverId: 's1', toolName: 'app_tool', serverKey: 'k1', resourceUri: 'ui://app' },
        appInput: { q: 'SECRET-INPUT' }
      }
    }
    const omitted = '[media omitted from this request to fit budget; "media" (image/png).]'
    const outer = {
      result: nested,
      content: [{ type: 'text', text: omitted }],
      _meta: nested._meta,
      metadata: nested.metadata
    }
    const output = normalize(outer, undefined, undefined, 'tool_exec')
    expect(output).toEqual({ type: 'text', value: omitted })
    expect(JSON.stringify(output)).not.toContain('AQIDBA')
    expect(JSON.stringify(output)).not.toContain('SECRET')
  })

  it('strips MCP App metadata from a source-less stored tool_exec result as JSON', () => {
    const nested = {
      structuredContent: { count: 1 },
      _meta: { secret: 'SECRET-META' },
      metadata: {
        type: 'mcp',
        app: { serverId: 's1', toolName: 'app_tool', serverKey: 'k1', resourceUri: 'ui://app' },
        appInput: { q: 'SECRET-INPUT' }
      }
    }
    const outer = { result: nested, _meta: nested._meta, metadata: nested.metadata }
    const output = normalize(outer, undefined, undefined, 'tool_exec')
    expect(output).toEqual({ type: 'json', value: { result: { structuredContent: { count: 1 } } } })
    expect(JSON.stringify(output)).not.toContain('SECRET')
  })

  it('leaves text-only and structured-only JSON outputs intact', () => {
    for (const value of [
      { content: [{ type: 'text', text: 'ok' }] },
      { content: [], structuredContent: { count: 3 } },
      { content: [], structuredContent: { item: imageRef } }
    ]) {
      expect(normalize(value)).toEqual({ type: 'json', value })
    }
  })
})
