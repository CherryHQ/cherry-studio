import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { readUIMessageStream, streamText } from 'ai'
import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ToolRegistry } from '../../registry'

const listTools = vi.fn()
const list = vi.fn()
const getById = vi.fn()
const callTool = vi.fn()

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'McpCatalogService') return { listTools }
      if (name === 'McpRuntimeService') return { callTool }
      throw new Error(`unexpected service: ${name}`)
    }
  }
}))

vi.mock('@main/data/services/McpServerService', () => ({
  mcpServerService: { list, getById }
}))

const { syncMcpToolsToRegistry } = await import('../mcpTools')

const TOOL_ID = 'mcp__s1__t'

function mcpTool() {
  return {
    id: TOOL_ID,
    serverId: 's1',
    serverName: 's1',
    name: 't',
    description: '',
    inputSchema: { type: 'object', properties: {} }
  }
}

const activeServer = { id: 's1', name: 's1', isActive: true }

function mockModelEmittingToolCall() {
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: convertArrayToReadableStream<LanguageModelV3StreamPart>([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolCallId: 'call-1', toolName: TOOL_ID, input: '{}' },
        {
          type: 'finish',
          finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 }
          }
        }
      ])
    })
  })
}

describe('MCP tool approval', () => {
  beforeEach(() => {
    listTools.mockReset()
    list.mockReset()
    getById.mockReset()
    callTool.mockReset()
    list.mockReturnValue({ items: [activeServer] })
    listTools.mockReturnValue([mcpTool()])
    callTool.mockResolvedValue({ isError: false, content: [{ type: 'text', text: 'ok' }] })
  })

  it.each([
    { ...activeServer, toolSettings: { t: { enabled: false } } },
    { ...activeServer, isActive: false },
    undefined
  ])('terminates an unavailable tool without requesting approval (%j)', async (liveServer) => {
    const reg = new ToolRegistry()
    await syncMcpToolsToRegistry(reg)
    const entry = reg.getByName(TOOL_ID)
    expect(entry).toBeDefined()

    getById.mockReturnValue(liveServer)

    const result = streamText({
      model: mockModelEmittingToolCall(),
      tools: { [TOOL_ID]: entry!.tool },
      prompt: 'call it'
    })

    const states: { state: string; errorText?: string }[] = []
    for await (const message of readUIMessageStream({ stream: result.toUIMessageStream() })) {
      for (const part of message.parts) {
        if (!('toolCallId' in part) || part.toolCallId !== 'call-1') continue
        states.push({ state: part.state, ...('errorText' in part ? { errorText: part.errorText } : {}) })
      }
    }

    expect(states.map((entry) => entry.state)).not.toContain('approval-requested')
    expect(states.at(-1)).toMatchObject({
      state: 'output-error',
      errorText: expect.stringMatching(/disabled/i)
    })
    expect(callTool).not.toHaveBeenCalled()
  })
})
