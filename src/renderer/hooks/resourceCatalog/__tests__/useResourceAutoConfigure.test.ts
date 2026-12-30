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
      { id: 'skill-review', name: 'Review', folderName: 'review', source: 'marketplace', isGlobalEnabled: true },
      {
        id: 'skill-computer',
        name: 'Computer',
        folderName: 'cherry-computer',
        source: 'marketplace',
        isGlobalEnabled: true
      },
      { id: 'skill-builtin', name: 'Builtin', folderName: 'builtin', source: 'builtin', isGlobalEnabled: true },
      { id: 'skill-off', name: 'Off', folderName: 'off', source: 'marketplace', isGlobalEnabled: false }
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
      { id: 'mcp-browser', name: '@cherry/browser', type: 'inMemory', isActive: true },
      {
        id: 'mcp-sequential',
        name: '@cherry/sequentialthinking',
        type: 'inMemory',
        isActive: true,
        installSource: 'builtin'
      }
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
    const { result } = renderHook(() => useResourceAutoConfigure('agent'))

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
        mcpServerIds: ['preset:@cherry/fetch', 'preset:@cherry/brave-search', 'preset:@cherry/sequentialthinking']
      })
    )
    const { result } = renderHook(() => useResourceAutoConfigure('assistant'))

    const draft = await result.current.generate({
      agentType: 'claude-code',
      purpose: 'Research the web',
      name: '',
      signal: new AbortController().signal
    })

    const offered = fetchGenerate.mock.calls.at(-1)![0].content
    expect(offered).not.toContain('mcp-hosted')
    expect(offered).toContain('preset:@cherry/fetch')
    // Brave Search needs an API key; sequential thinking is already installed and listed by its own ID.
    expect(offered).not.toContain('preset:@cherry/brave-search')
    expect(offered).not.toContain('preset:@cherry/sequentialthinking')
    expect(draft?.mcpServerIds).toEqual(['preset:@cherry/fetch'])
  })

  it('installs picked featured servers once, active, and swaps in their new IDs', async () => {
    installPreset.mockResolvedValue({ id: 'mcp-fetch-new', name: '@cherry/fetch' })
    const { result } = renderHook(() => useResourceAutoConfigure('agent'))

    const ids = await result.current.installFeaturedMcpServers(['mcp-github', 'preset:@cherry/fetch'])

    expect(ids).toEqual(['mcp-github', 'mcp-fetch-new'])
    expect(installPreset).toHaveBeenCalledWith({ body: { name: '@cherry/fetch', activate: true } })
  })

  it('fails when a featured server cannot be installed', async () => {
    installPreset.mockRejectedValue(new Error('npm offline'))
    const { result } = renderHook(() => useResourceAutoConfigure('agent'))

    await expect(result.current.installFeaturedMcpServers(['preset:@cherry/fetch'])).rejects.toThrow('npm offline')
  })

  it('omits uninstalled featured MCP presets and cherry-computer when auto-configuring a local Agent', async () => {
    fetchGenerate.mockResolvedValue(
      JSON.stringify({
        name: 'Local Reviewer',
        prompt: 'Review diffs.',
        skillIds: ['skill-review', 'skill-computer'],
        mcpServerIds: ['mcp-github', 'preset:@cherry/fetch']
      })
    )
    const { result } = renderHook(() => useResourceAutoConfigure('agent'))

    const draft = await result.current.generate({
      agentType: 'local',
      localRuntime: { presetId: 'codex' },
      purpose: 'Review diffs locally',
      name: 'Local Reviewer',
      signal: new AbortController().signal
    })

    const offered = fetchGenerate.mock.calls.at(-1)![0].content
    expect(offered).toContain('Runtime: local coding CLI')
    expect(offered).toContain('mcp-github')
    expect(offered).not.toContain('preset:@cherry/fetch')
    expect(offered).not.toContain('skill-computer')
    expect(draft?.skillIds).toEqual(['skill-review'])
    expect(draft?.mcpServerIds).toEqual(['mcp-github'])
  })

  it('offers no session MCP servers, knowledge bases, or skills when auto-configuring a local runtime with supportsSessionMcp false', async () => {
    fetchGenerate.mockResolvedValue(
      JSON.stringify({
        name: 'OpenClaw Helper',
        prompt: 'Help via OpenClaw.',
        knowledgeBaseIds: ['kb-docs'],
        skillIds: ['skill-review'],
        mcpServerIds: ['mcp-github']
      })
    )
    const { result } = renderHook(() => useResourceAutoConfigure('agent'))

    const draft = await result.current.generate({
      agentType: 'local',
      localRuntime: { presetId: 'openclaw' },
      purpose: 'Run OpenClaw tasks',
      name: 'OpenClaw Helper',
      signal: new AbortController().signal
    })

    expect(draft).toMatchObject({
      name: 'OpenClaw Helper',
      knowledgeBaseIds: [],
      skillIds: [],
      mcpServerIds: []
    })
  })
})
