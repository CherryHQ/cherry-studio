import type { Client } from '@modelcontextprotocol/client'
import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { installMock, toggleMock } = vi.hoisted(() => ({ installMock: vi.fn(), toggleMock: vi.fn() }))
const fetchMock = vi.hoisted(() => vi.fn())

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) => {
      if (name === 'PluginManagerService') {
        return { installRemoteSkill: installMock }
      }
      throw new Error(`Unexpected application.get(${name})`)
    })
  }
}))
vi.mock('@main/ai/skills/SkillService', () => ({
  skillService: { toggle: toggleMock }
}))
vi.mock('electron', () => ({ net: { fetch: fetchMock } }))

const { McpServer } = await import('@modelcontextprotocol/server')
const { withComponentPreferences } = await import('@main/services/plugins/builtin/mcpPreferences')
const { CHERRY_MCP_SERVER } = await import('@shared/ai/tools/cherryToolIdentity')
const { remoteSkillTools } = await import('@shared/ai/tools/mcpSourcePolicy')
const { registerRemoteMcpSkills, registerSkillMarketplace } = await import('../skills')

type Result = { isError?: boolean; content: Array<{ type: string; text: string }> }
const clients: Client[] = []

function buildSkillsTestServer(agentId: string, sessionId?: string) {
  const server = new McpServer({ name: CHERRY_MCP_SERVER.EXTENSIONS, version: '1.0.0' })
  registerSkillMarketplace(server, agentId)
  if (sessionId) registerRemoteMcpSkills(server, agentId, sessionId)
  return withComponentPreferences(server, CHERRY_MCP_SERVER.EXTENSIONS, {
    hostTools: sessionId ? Object.values(remoteSkillTools) : []
  })
}

async function createServer(agentId = 'agent-1'): Promise<Client> {
  const client = await connectMcpTestClient(() => buildSkillsTestServer(agentId))
  clients.push(client)
  return client
}

async function callTool(client: Client | Promise<Client>, name: string, args: Record<string, unknown>) {
  return (await (await client).callTool({ name, arguments: args })) as Result
}

function mockMarketplace(skills: unknown[]) {
  fetchMock.mockImplementation(async (url: string) => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => {
      if (url.startsWith('https://skills.sh/')) return { skills: [] }
      if (url.startsWith('https://clawhub.ai/')) return { results: [] }
      return { skills }
    }
  }))
}

describe('skills MCP server', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()))
  })

  it('leaves remote workflows mounted and rejects stale marketplace installs', async () => {
    const active = await createServer()
    mockBuiltinPlugins(['builtin.extensions'])
    const next = await connectMcpTestClient(() => buildSkillsTestServer('agent-1', 'session-1'))
    clients.push(next)
    expect((await next.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
      'list_mcp_skills',
      'load_mcp_skill',
      'read_mcp_skill_file'
    ])
    const stale = await callTool(active, 'install_skill', { install_source: 'opaque' })
    expect(stale.isError).toBe(true)
    expect(stale.content[0].text).toContain('disabled')
    expect(installMock).not.toHaveBeenCalled()
  })

  describe('search_skills', () => {
    it.each(['https://', 'https:/', 'https:', 'https:\\', '//'])(
      'rejects credential-bearing descriptor URLs (%s) without registry requests or secret echo',
      async (prefix) => {
        const result = await callTool(createServer(), 'search_skills', {
          query: prefix + 'name:do-not-disclose@gitea.example/o/r/src/branch/main/SKILL.md'
        })
        expect(result.isError).toBe(true)
        expect(JSON.stringify(result)).not.toContain('do-not-disclose')
        expect(fetchMock).not.toHaveBeenCalled()
      }
    )

    it(`searches marketplaces for keyword queries containing a colon label`, async () => {
      mockMarketplace([])

      const result = await callTool(createServer(), `search_skills`, { query: `TypeScript: AST refactoring` })

      expect(result.isError).toBeFalsy()
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(
        expect.arrayContaining([expect.stringContaining(`TypeScript`)])
      )
    })

    it('returns matches with an install_source built from the real directoryPath', async () => {
      mockMarketplace([
        {
          id: 's1',
          name: 'React Best Practices',
          namespace: 'vercel-labs',
          description: 'React perf',
          author: 'vercel',
          stars: 42,
          installs: 100,
          sourceUrl: 'https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices',
          metadata: {
            repoOwner: 'vercel-labs',
            repoName: 'agent-skills',
            directoryPath: 'skills/react-best-practices'
          }
        }
      ])

      const result = await callTool(createServer(), 'search_skills', { query: 'react perf' })
      const payload = JSON.parse(
        result.content[0].text.slice(result.content[0].text.indexOf('['), result.content[0].text.lastIndexOf(']') + 1)
      )

      expect(result.isError).toBeFalsy()
      expect(payload).toEqual([
        expect.objectContaining({
          stars: 42,
          source_registry: 'claude-plugins.dev',
          source_url: 'https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices',
          install_source: 'claude-plugins:vercel-labs/agent-skills/skills/react-best-practices'
        })
      ])
    })

    it('searches every marketplace supported by the renderer', async () => {
      fetchMock.mockImplementation(async (url: string) => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => {
          if (url.startsWith('https://skills.sh/')) {
            return {
              query: 'developer tools',
              count: 1,
              skills: [
                {
                  id: 'owner/repo/web-search',
                  skillId: 'web-search',
                  name: 'Web Search',
                  source: 'owner/repo',
                  installs: 12
                }
              ]
            }
          }
          if (url.startsWith('https://clawhub.ai/')) {
            return {
              results: [
                {
                  score: 1,
                  slug: 'code-review',
                  displayName: 'Code Review',
                  summary: 'Review code',
                  version: '1.0.0',
                  updatedAt: 1,
                  ownerHandle: 'owner'
                }
              ]
            }
          }
          return { skills: [] }
        }
      }))

      const result = await callTool(createServer(), 'search_skills', { query: 'developer tools' })
      const payload = JSON.parse(
        result.content[0].text.slice(result.content[0].text.indexOf('['), result.content[0].text.lastIndexOf(']') + 1)
      )

      expect(payload).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source_registry: 'skills.sh', install_source: 'skills.sh:owner/repo/web-search' }),
          expect.objectContaining({ source_registry: 'clawhub.ai', install_source: 'clawhub:owner/code-review' })
        ])
      )
    })

    it('builds install_source from directoryPath, not the display name (regression)', async () => {
      // Real data has display names that differ entirely from the directory.
      mockMarketplace([
        {
          id: 'ad',
          name: 'Agent Development',
          namespace: 'anthropics',
          installs: 1,
          metadata: {
            repoOwner: 'anthropics',
            repoName: 'claude-code',
            directoryPath: 'plugins/plugin-dev/skills/agent-development'
          }
        }
      ])

      const result = await callTool(createServer(), 'search_skills', { query: 'agent dev' })

      expect(result.content[0].text).toContain(
        'claude-plugins:anthropics/claude-code/plugins/plugin-dev/skills/agent-development'
      )
      // The identifier must NOT be assembled from the display name.
      expect(result.content[0].text).not.toContain('anthropics/claude-code/Agent Development')
    })

    it('drops results without a resolvable install directory (fail closed)', async () => {
      mockMarketplace([{ id: 'x', name: 'No Dir', namespace: 'ns', metadata: { repoOwner: 'o', repoName: 'r' } }])

      const result = await callTool(createServer(), 'search_skills', { query: 'x' })

      expect(result.content[0].text).toContain('No installable skills found')
    })

    it.each([
      [
        'repository-root blob link',
        'https://github.com/Viy1204/recruiting-copilot/blob/master/SKILL.md',
        'https://github.com/Viy1204/recruiting-copilot/blob/master/SKILL.md'
      ],
      [
        'official raw link',
        'https://github.com/Viy1204/recruiting-copilot/raw/refs/heads/master/SKILL.md',
        'https://raw.githubusercontent.com/Viy1204/recruiting-copilot/refs/heads/master/SKILL.md'
      ]
    ])('resolves a %s without querying registries', async (_case, url, canonicalUrl) => {
      const server = createServer()
      installMock.mockResolvedValue({ id: 'skill-1', name: 'recruiting-copilot', folderName: 'recruiting-copilot' })
      toggleMock.mockReturnValue({ id: 'skill-1', isGlobalEnabled: true, isEnabled: true })

      const search = await callTool(server, 'search_skills', { query: url })

      expect(fetchMock).not.toHaveBeenCalled()
      expect(search.content[0].text).toContain(`github:${canonicalUrl}`)

      const install = await callTool(server, 'install_skill', { install_source: `github:${canonicalUrl}` })
      expect(installMock).toHaveBeenCalledWith({ installSource: `github:${canonicalUrl}` })
      expect(install.isError).toBeFalsy()
      expect(install.content[0].text).toContain('and enabled for this agent')
    })

    it.each([{}, { query: '' }])('rejects a missing or empty query without searching: %j', async (args) => {
      const result = await callTool(createServer(), 'search_skills', args)
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('Input validation error')
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  describe('install_skill', () => {
    it('installs the exact install_source via PluginManagerService and enables it for the current agent', async () => {
      const server = createServer('agent-42')
      mockMarketplace([
        {
          id: 'react',
          name: 'React Best Practices',
          namespace: 'vercel-labs',
          metadata: {
            repoOwner: 'vercel-labs',
            repoName: 'agent-skills',
            directoryPath: 'skills/react-best-practices'
          }
        }
      ])
      installMock.mockResolvedValue({
        id: 'skill-1',
        name: 'React Best Practices',
        folderName: 'react-best-practices',
        description: 'React perf'
      })
      toggleMock.mockReturnValue({ id: 'skill-1', isGlobalEnabled: true, isEnabled: true })

      const installSource = 'claude-plugins:vercel-labs/agent-skills/skills/react-best-practices'
      await callTool(server, 'search_skills', { query: 'react' })
      const result = await callTool(server, 'install_skill', { install_source: installSource })

      expect(installMock).toHaveBeenCalledWith({ installSource })
      expect(toggleMock).toHaveBeenCalledWith({ skillId: 'skill-1', agentId: 'agent-42', isEnabled: true })
      expect(result.isError).toBeFalsy()
      expect(result.content[0].text).toContain('and enabled for this agent')
    })

    it.each([
      [{ isGlobalEnabled: false, isEnabled: false }, 'not active for this agent: currently disabled in Settings'],
      [{ isGlobalEnabled: false, isEnabled: true }, 'not active for this agent: currently disabled in Settings'],
      [{ isGlobalEnabled: true, isEnabled: false }, 'warning: failed to enable'],
      [null, 'warning: failed to enable']
    ] as const)('reports an inactive installation for toggle result %j', async (enabled, reason) => {
      const server = createServer()
      const url = 'https://github.com/owner/repo/blob/main/skills/demo/SKILL.md'
      installMock.mockResolvedValue({ id: 'skill-1', name: 'Demo', folderName: 'demo' })
      toggleMock.mockReturnValue(enabled)
      await callTool(server, 'search_skills', { query: url })
      const result = await callTool(server, 'install_skill', { install_source: `github:${url}` })

      expect(result.isError).toBeFalsy()
      expect(result.content[0].text).toContain(`Skill installed (${reason})`)
      expect(result.content[0].text).not.toContain('enabled for this agent')
    })

    it('rejects an install_source that was not returned by this server session', async () => {
      const result = await callTool(createServer(), 'install_skill', {
        install_source: 'skills.sh:owner/repo/unreviewed'
      })

      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('was not returned by search_skills in this session')
      expect(installMock).not.toHaveBeenCalled()
    })

    it('errors when install_source is missing (never touches PluginManagerService)', async () => {
      const result = await callTool(createServer(), 'install_skill', {})
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('Input validation error')
      expect(installMock).not.toHaveBeenCalled()
    })

    it('does not honor an install_source issued to a different connection', async () => {
      mockMarketplace([
        { id: 'c', name: 'C', namespace: 'a', metadata: { repoOwner: 'a', repoName: 'b', directoryPath: 'c' } }
      ])
      await callTool(createServer(), 'search_skills', { query: 'c' })

      const result = await callTool(createServer(), 'install_skill', { install_source: 'claude-plugins:a/b/c' })

      expect(result.isError).toBe(true)
      expect(installMock).not.toHaveBeenCalled()
    })

    it('surfaces an install failure as an error result, not a throw', async () => {
      const server = createServer()
      mockMarketplace([
        {
          id: 'c',
          name: 'C',
          namespace: 'a',
          metadata: { repoOwner: 'a', repoName: 'b', directoryPath: 'c' }
        }
      ])
      installMock.mockRejectedValue(new Error('clone failed'))
      await callTool(server, 'search_skills', { query: 'c' })
      const result = await callTool(server, 'install_skill', { install_source: 'claude-plugins:a/b/c' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('clone failed')
    })
  })
})
