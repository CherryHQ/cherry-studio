import { beforeEach, describe, expect, it, vi } from 'vitest'

const { aiStreamManagerMock, agentSessionMessageServiceMock, messageServiceMock, childTimelinesMock } = vi.hoisted(
  () => ({
    aiStreamManagerMock: {
      getDeferredToolOutput: vi.fn(),
      getDeferredToolPart: vi.fn()
    },
    agentSessionMessageServiceMock: {
      getSessionToolOutput: vi.fn(),
      getSessionToolOutputRange: vi.fn(),
      getSessionToolPart: vi.fn(),
      resolveToolResultMessageId: vi.fn()
    },
    messageServiceMock: {
      getById: vi.fn()
    },
    childTimelinesMock: {
      toolResult: vi.fn(),
      toolPart: vi.fn()
    }
  })
)

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) => {
      if (name === 'AiStreamManager') return aiStreamManagerMock
      throw new Error(`Unexpected service: ${name}`)
    })
  }
}))

vi.mock('@data/services/AgentSessionMessageService', () => ({
  agentSessionMessageService: agentSessionMessageServiceMock
}))

vi.mock('@data/services/MessageService', () => ({
  messageService: messageServiceMock
}))

vi.mock('@data/services/FileEntryService', () => ({
  fileEntryService: { findById: vi.fn() }
}))

vi.mock('@main/ai/agentSession/childTimelines', () => ({
  childTimelines: childTimelinesMock
}))

import { readToolResult, TOOL_RESULT_PREVIEW_BYTES } from '@main/ai/messages/toolResultRead'

describe('readToolResult deferred input & canonicalEdit sections (AC2)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    aiStreamManagerMock.getDeferredToolPart.mockReturnValue({ found: false })
    childTimelinesMock.toolPart.mockReturnValue(undefined)
    agentSessionMessageServiceMock.resolveToolResultMessageId.mockReturnValue('msg-1')
    agentSessionMessageServiceMock.getSessionToolPart.mockReturnValue({ found: false })
  })

  it('serves deferred input in both preview and full modes from a persisted agent-session row', async () => {
    const hugeCommand = 'echo ' + 'x'.repeat(TOOL_RESULT_PREVIEW_BYTES + 4096)
    agentSessionMessageServiceMock.getSessionToolPart.mockReturnValue({
      found: true,
      part: {
        type: 'dynamic-tool',
        state: 'output-available',
        toolName: 'Bash',
        toolCallId: 'call-1',
        input: { command: hugeCommand, cwd: '/repo' },
        output: 'ok'
      }
    })

    const preview = await readToolResult({
      topicId: 'agent-session:s1',
      messageId: 'msg-1',
      partId: 'part-1',
      toolCallId: 'call-1',
      purpose: 'preview',
      section: 'input'
    })
    expect(preview).toMatchObject({ status: 'ready', purpose: 'preview', truncated: true })
    expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThanOrEqual(TOOL_RESULT_PREVIEW_BYTES)

    const full = await readToolResult({
      topicId: 'agent-session:s1',
      messageId: 'msg-1',
      partId: 'part-1',
      toolCallId: 'call-1',
      purpose: 'full',
      section: 'input'
    })
    expect(full).toEqual({
      status: 'ready',
      purpose: 'full',
      output: { command: hugeCommand, cwd: '/repo' }
    })
  })

  it('prefers the active live stream when reading canonicalEdit hunks and falls back to persisted chat messages', async () => {
    aiStreamManagerMock.getDeferredToolPart.mockReturnValueOnce({
      found: true,
      part: {
        type: 'dynamic-tool',
        state: 'output-available',
        toolName: 'Edit',
        toolCallId: 'call-live',
        input: { file_path: '/repo/a.ts' },
        output: 'ok',
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'edit',
              rawName: 'Edit',
              filePath: '/repo/a.ts',
              oldString: 'const a = 1',
              newString: 'const a = 2'
            }
          }
        }
      }
    })

    const liveResult = await readToolResult({
      topicId: 'agent-session:s1',
      messageId: 'msg-live',
      toolCallId: 'call-live',
      purpose: 'full',
      section: 'canonicalEdit'
    })
    expect(liveResult).toEqual({
      status: 'ready',
      purpose: 'full',
      output: {
        filePath: '/repo/a.ts',
        changeKind: 'modified',
        hunks: [{ oldString: 'const a = 1', newString: 'const a = 2' }]
      }
    })

    messageServiceMock.getById.mockReturnValueOnce({
      topicId: 'topic-9',
      data: {
        parts: [
          {
            type: 'dynamic-tool',
            state: 'output-available',
            toolName: 'Write',
            toolCallId: 'call-chat',
            input: { file_path: '/repo/b.ts', content: 'hello\nworld' },
            output: 'wrote',
            callProviderMetadata: {
              cherry: {
                canonicalTool: {
                  kind: 'write',
                  rawName: 'Write',
                  filePath: '/repo/b.ts',
                  created: true,
                  content: 'hello\nworld'
                }
              }
            }
          }
        ]
      }
    })

    const chatResult = await readToolResult({
      topicId: 'topic-9',
      messageId: 'msg-chat',
      toolCallId: 'call-chat',
      purpose: 'full',
      section: 'canonicalEdit'
    })
    expect(chatResult).toEqual({
      status: 'ready',
      purpose: 'full',
      output: {
        filePath: '/repo/b.ts',
        changeKind: 'added',
        hunks: [{ oldString: '', newString: 'hello\nworld', newStartLine: 1 }],
        fullContent: 'hello\nworld'
      }
    })
  })

  it('returns unavailable when the target tool part is missing or has no canonical edit payload', async () => {
    const missing = await readToolResult({
      topicId: 'agent-session:s1',
      messageId: 'msg-missing',
      toolCallId: 'call-missing',
      purpose: 'full',
      section: 'canonicalEdit'
    })
    expect(missing).toEqual({ status: 'unavailable' })

    agentSessionMessageServiceMock.getSessionToolPart.mockReturnValueOnce({
      found: true,
      part: {
        type: 'dynamic-tool',
        state: 'output-available',
        toolName: 'Read',
        toolCallId: 'call-read',
        input: { file_path: '/repo/c.ts' },
        output: 'content'
      }
    })
    const nonEdit = await readToolResult({
      topicId: 'agent-session:s1',
      messageId: 'msg-1',
      toolCallId: 'call-read',
      purpose: 'full',
      section: 'canonicalEdit'
    })
    expect(nonEdit).toEqual({ status: 'unavailable' })
  })
})
