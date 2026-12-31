import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  readFile: vi.fn(),
  getDeferredToolOutput: vi.fn(() => ({ found: false as const })),
  resolveMessageId: vi.fn<() => string | undefined>(() => undefined),
  getSessionToolOutput: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'AiStreamManager') return { getDeferredToolOutput: mocks.getDeferredToolOutput }
      if (name === 'FileManager') return { read: mocks.readFile }
      return {}
    }
  }
}))

vi.mock('@data/services/FileEntryService', () => ({
  fileEntryService: { findById: mocks.findById }
}))

vi.mock('@data/services/AgentSessionMessageService', () => ({
  agentSessionMessageService: {
    resolveToolResultMessageId: mocks.resolveMessageId,
    getSessionToolOutput: mocks.getSessionToolOutput
  }
}))

import {
  parseToolResultImageUrl,
  projectToolResultImageResources,
  readToolResultImage
} from '../toolResultImageResources'

const ref = { topicId: 'topic:1', messageId: 'message/1', toolCallId: 'call 1' }

describe('tool result image resource projection', () => {
  it('replaces inline images and image_ref blocks with resource links while keeping sibling resources', () => {
    const output = {
      content: [
        { type: 'text', text: 'caption' },
        { type: 'image', data: 'A'.repeat(2 * 1024 * 1024), mimeType: 'image/png' },
        { type: 'resource_link', uri: 'file:///existing.png', name: 'existing' },
        { type: 'image_ref', fileEntryId: 'file-entry-2', mimeType: 'image/jpeg', bytes: 1234 }
      ]
    }
    const preview = projectToolResultImageResources(output, ref)
    expect(JSON.stringify(preview).length).toBeLessThan(1024)
    expect(preview).toEqual({
      content: [
        output.content[0],
        {
          type: 'resource_link',
          uri: 'cherry-media://tool-result/topic%3A1/message%2F1/call%201/0',
          name: 'image',
          mimeType: 'image/png'
        },
        output.content[2],
        {
          type: 'resource_link',
          uri: 'cherry-media://tool-result/topic%3A1/message%2F1/call%201/1',
          name: 'image',
          mimeType: 'image/jpeg'
        }
      ]
    })
    expect(output.content[1]).toHaveProperty('data')
  })

  it('decodes only complete bounded image identities', () => {
    expect(parseToolResultImageUrl(new URL('cherry-media://tool-result/topic%3A1/message%2F1/call%201/0'))).toEqual({
      ...ref,
      imageIndex: 0
    })
    expect(
      parseToolResultImageUrl(new URL('cherry-media://tool-result/topic%3A1/message%2F1/call%201/0?part=stable-part'))
    ).toEqual({ ...ref, partId: 'stable-part', imageIndex: 0 })
    for (const suffix of [
      'topic/message/call/-1',
      'topic/message/call/',
      'topic/message/call/NaN',
      'topic/message/call/0/extra',
      'topic/message/%xx/0'
    ]) {
      expect(parseToolResultImageUrl(new URL(`cherry-media://tool-result/${suffix}`))).toBeUndefined()
    }
  })

  it('reads image_ref bytes through FileManager only for internal auto-cleanup entries', async () => {
    const agentRef = { topicId: 'agent-session:s1', messageId: 'msg-1', toolCallId: 'call-1' }
    mocks.getSessionToolOutput.mockReturnValue({
      found: true,
      output: {
        content: [{ type: 'image_ref', fileEntryId: 'fe-1', mimeType: 'image/webp', bytes: 3 }]
      }
    })
    mocks.findById.mockReturnValue({ id: 'fe-1', origin: 'internal', cleanupPolicy: 'delete_when_unreferenced' })
    mocks.readFile.mockResolvedValue({ content: new Uint8Array([1, 2, 3]), mime: 'image/webp' })

    await expect(readToolResultImage(agentRef, 0)).resolves.toEqual({
      data: Buffer.from([1, 2, 3]),
      mimeType: 'image/webp'
    })

    // Non-internal entries fail closed
    mocks.findById.mockReturnValue({ id: 'fe-1', origin: 'user', cleanupPolicy: 'keep' })
    await expect(readToolResultImage(agentRef, 0)).resolves.toBeUndefined()
  })

  it('ignores media-shaped payloads inside structuredContent during projection and reads (Finding #6)', async () => {
    const output = {
      content: [{ type: 'image_ref', fileEntryId: 'fe-content', mimeType: 'image/png', bytes: 12 }],
      structuredContent: { nested: { type: 'image', mimeType: 'image/png', data: 'RAW_STRUCTURED' } }
    }
    expect(projectToolResultImageResources(output, ref)).toEqual({
      content: [
        {
          type: 'resource_link',
          uri: 'cherry-media://tool-result/topic%3A1/message%2F1/call%201/0',
          name: 'image',
          mimeType: 'image/png'
        }
      ],
      structuredContent: output.structuredContent
    })

    mocks.getSessionToolOutput.mockReturnValue({ found: true, output })
    await expect(readToolResultImage({ ...ref, topicId: 'agent-session:s1' }, 1)).resolves.toBeUndefined()
  })

  it('projects and reads Anthropic source.base64 inline images and forwards partId to persisted lookup', async () => {
    const payload = Buffer.from('jpeg-bytes')
    const output = [
      { type: 'text', text: 'caption' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: payload.toString('base64') } }
    ]
    expect(projectToolResultImageResources(output, { ...ref, partId: 'part-1' })).toEqual([
      output[0],
      {
        type: 'resource_link',
        uri: 'cherry-media://tool-result/topic%3A1/message%2F1/call%201/0?part=part-1',
        name: 'image',
        mimeType: 'image/jpeg'
      }
    ])

    mocks.getSessionToolOutput.mockClear()
    mocks.resolveMessageId.mockReturnValueOnce('msg-1')
    mocks.getSessionToolOutput.mockReturnValue({ found: true, output })
    await expect(
      readToolResultImage(
        { topicId: 'agent-session:s1', messageId: 'msg-1', toolCallId: 'call-1', partId: 'part-1' },
        0
      )
    ).resolves.toEqual({ data: payload, mimeType: 'image/jpeg' })
    expect(mocks.resolveMessageId).toHaveBeenCalledWith('s1', 'part-1', 'call-1')
    expect(mocks.getSessionToolOutput).toHaveBeenCalledWith('s1', 'msg-1', 'call-1', 'part-1')
  })
})
