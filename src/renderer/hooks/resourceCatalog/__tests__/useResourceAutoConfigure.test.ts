import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useResourceAutoConfigure } from '../useResourceAutoConfigure'

const fetchGenerate = vi.hoisted(() => vi.fn<(input: { content: string; utilityTask?: boolean }) => Promise<string>>())
const installPreset = vi.hoisted(() => vi.fn())

vi.mock('@renderer/utils/aiGeneration', () => ({ fetchGenerate }))
vi.mock('@renderer/hooks/useSkills', () => ({
  useInstalledSkills: () => ({
    loading: false,
    skills: [
      { id: 'skill-review', name: 'Review', source: 'marketplace', isGlobalEnabled: true },
      { id: 'skill-builtin', name: 'Builtin', source: 'builtin', isGlobalEnabled: true },
      { id: 'skill-off', name: 'Off', source: 'marketplace', isGlobalEnabled: false }
    ]
  })
}))
vi.mock('@renderer/hooks/useKnowledgeBase', () => ({
  useKnowledgeBases: () => ({ isLoading: false, bases: [{ id: 'kb-docs', name: 'Docs' }] })
}))
vi.mock('@renderer/hooks/useMcpServer', () => ({
  useMcpServers: () => ({
    isLoading: false,
    mcpServers: [
      { id: 'mcp-github', name: 'GitHub', type: 'stdio', isActive: true },
      { id: 'mcp-inactive', name: 'Inactive', type: 'stdio', isActive: false },
      { id: 'mcp-hosted', name: 'Review', type: 'inMemory', sourcePluginId: 'cherry.github', isActive: true },
      { id: 'mcp-browser', name: '@cherry/browser', type: 'inMemory', isActive: true }
    ]
  })
}))

describe('useResourceAutoConfigure', () => {
  beforeEach(() => {
    MockUseDataApiUtils.resetMocks()
    installPreset.mockReset()
    MockUseDataApiUtils.mockMutationWithTrigger('POST', '/mcp-servers/install-preset', installPreset)
  })

  it('never links builtin or disabled skills, or inactive or browser MCP servers', async () => {
    fetchGenerate.mockResolvedValue(
      JSON.stringify({
        name: 'Reviewer',
        prompt: 'You review.',
        skillIds: ['skill-review', 'skill-builtin', 'skill-off'],
        mcpServerIds: ['mcp-github', 'mcp-inactive', 'mcp-browser', 'mcp-hosted'],
        knowledgeBaseIds: ['kb-docs']
      })
    )
    const { result } = renderHook(() => useResourceAutoConfigure())

    const draft = await result.current.generate({
      agentType: 'claude-code',
      purpose: 'Review PRs',
      name: '',
      signal: new AbortController().signal
    })

    expect(result.current.ready).toBe(true)
    expect(draft).toMatchObject({
      skillIds: ['skill-review'],
      mcpServerIds: ['mcp-github'],
      knowledgeBaseIds: ['kb-docs']
    })
    expect(fetchGenerate.mock.calls[0][0].utilityTask).toBe(true)
    const offered = fetchGenerate.mock.calls[0][0].content
    for (const hidden of ['skill-builtin', 'skill-off', 'mcp-inactive', 'mcp-browser', 'mcp-hosted']) {
      expect(offered).not.toContain(hidden)
    }
  })

  it('offers uninstalled configuration-free featured MCP servers by preset ID, never ones that need configuration', async () => {
    fetchGenerate.mockResolvedValue(
      JSON.stringify({
        name: 'Researcher',
        prompt: 'You research.',
        mcpServerIds: ['preset:@cherry/python', 'preset:@cherry/dify-knowledge', 'preset:@cherry/memory']
      })
    )
    const { result } = renderHook(() => useResourceAutoConfigure())

    const draft = await result.current.generate({
      agentType: 'claude-code',
      purpose: 'Research the web',
      name: '',
      signal: new AbortController().signal
    })

    const offered = fetchGenerate.mock.calls.at(-1)![0].content
    expect(offered).not.toContain('mcp-hosted')
    expect(offered).toContain('preset:@cherry/python')
    // Memory and Dify Knowledge require external configuration, so they are not offered as config-free presets.
    expect(offered).not.toContain('preset:@cherry/dify-knowledge')
    expect(offered).not.toContain('preset:@cherry/memory')
    expect(draft?.mcpServerIds).toEqual(['preset:@cherry/python'])
  })

  it('installs picked featured servers once, active, and swaps in their new IDs', async () => {
    installPreset.mockResolvedValue({ id: 'mcp-python-new', name: '@cherry/python' })
    const { result } = renderHook(() => useResourceAutoConfigure())

    const ids = await result.current.installFeaturedMcpServers(['mcp-github', 'preset:@cherry/python'])

    expect(ids).toEqual(['mcp-github', 'mcp-python-new'])
    expect(installPreset).toHaveBeenCalledWith({ body: { name: '@cherry/python', activate: true } })
  })

  it('fails when a featured server cannot be installed', async () => {
    installPreset.mockRejectedValue(new Error('npm offline'))
    const { result } = renderHook(() => useResourceAutoConfigure())

    await expect(result.current.installFeaturedMcpServers(['preset:@cherry/python'])).rejects.toThrow('npm offline')
  })
})
