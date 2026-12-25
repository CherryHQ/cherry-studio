import { describe, expect, it, vi } from 'vitest'

import { getToolsForScope } from '@renderer/components/composer/tools/builtinTools'
import { TopicType } from '@renderer/components/composer/tools/types'

const { mockIsGenerateImageModel, mockIsReasoningModel, mockIsSupportedToolUse } = vi.hoisted(() => ({
  mockIsGenerateImageModel: vi.fn(),
  mockIsReasoningModel: vi.fn(),
  mockIsSupportedToolUse: vi.fn()
}))

vi.mock('@renderer/utils/model', () => ({
  isGenerateImageModel: (...args: unknown[]) => mockIsGenerateImageModel(...args),
  isReasoningModel: (...args: unknown[]) => mockIsReasoningModel(...args)
}))

vi.mock('@renderer/utils/assistant', () => ({
  isSupportedToolUse: (...args: unknown[]) => mockIsSupportedToolUse(...args)
}))

vi.mock('@renderer/components/composer/tools/components/KnowledgeBaseButton', () => ({
  KnowledgeBaseToolRuntime: () => null
}))

vi.mock('@renderer/components/composer/tools/components/QuickPhrasesButton', () => ({
  QuickPhrasesToolRuntime: () => null
}))

vi.mock('@renderer/components/composer/tools/components/WebSearchButton', () => ({
  WebSearchToolRuntime: () => null
}))

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: () => ({ agent: undefined })
}))

vi.mock('@renderer/hooks/useMcpRuntimeStatus', () => ({
  useMcpRuntimeStatusMap: () => ({})
}))

vi.mock('@renderer/hooks/useMcpServer', () => ({
  useMcpServers: () => ({ mcpServers: [] })
}))

describe('composer tool visibility', () => {
  it('keeps composer operations available while omitting Cherry resources for local sessions', () => {
    const tools = getToolsForScope(TopicType.Session, { session: { agentId: 'local', agentType: 'local' } }).map(
      (tool) => tool.key
    )
    expect(tools).toContain('attachment')
    expect(tools).toContain('dictation')
    expect(tools).not.toContain('knowledge_base')
    expect(tools).not.toContain('mcp_status')
    expect(tools).not.toContain('mcp_prompts')
    expect(tools).not.toContain('mcp_resources')
    expect(tools).toContain('note-reference')
    expect(tools).not.toContain('permission_mode')
    expect(tools).toContain('slash_commands')
  })

  it('keeps session controls and shared MCP tools without exposing general knowledge bindings', () => {
    const tools = getToolsForScope(TopicType.Session, {
      session: {
        agentType: 'pi-durable',
        settings: { permissionMode: 'default', onPermissionModeChange: vi.fn(), onMcpServerIdsChange: vi.fn() }
      }
    }).map((tool) => tool.key)
    expect(tools).toEqual(
      expect.arrayContaining(['attachment', 'permission_mode', 'mcp_status', 'mcp_resources', 'mcp_prompts'])
    )
    expect(tools).not.toContain('knowledge_base')
  })

  it.each(['pi-durable', 'claude-code'] as const)(
    'keeps Cherry permission controls available to the %s runtime',
    (agentType) => {
      const tools = getToolsForScope(TopicType.Session, { session: { agentId: 'agent', agentType } })
      expect(tools.map((tool) => tool.key)).toEqual(
        expect.arrayContaining(['permission_mode', 'knowledge_base', 'mcp_status'])
      )
    }
  )
})
