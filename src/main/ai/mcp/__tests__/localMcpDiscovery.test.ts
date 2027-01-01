import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { buildLocalMcpSources, discoverLocalMcpServers } from '../localMcpDiscovery'

const tempRoots: string[] = []

async function makeTempDir(prefix = 'local-mcp-discovery-'): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })))
})

describe('localMcpDiscovery', () => {
  it('builds local MCP config sources for Claude, Cursor, Windsurf, Codex, Gemini, VS Code, OpenCode, and Qwen', () => {
    const sources = buildLocalMcpSources(
      '/home/demo',
      { CLAUDE_CONFIG_DIR: '~/.claude-alt', CODEX_HOME: '/opt/codex', XDG_CONFIG_HOME: '/home/demo/.xdg' },
      'darwin'
    )
    const byId = new Map(sources.map((s) => [s.id, s]))

    expect(byId.get('claude-code-home')?.configPath).toBe('/home/demo/.claude.json')
    expect(byId.get('claude-code-dir')?.configPath).toBe('/home/demo/.claude-alt/mcp.json')
    expect(byId.get('codex')).toMatchObject({ configPath: '/opt/codex/config.toml', format: 'codex-toml' })
    expect(byId.get('vscode')).toMatchObject({
      configPath: '/home/demo/Library/Application Support/Code/User/mcp.json',
      format: 'vscode-json'
    })
    expect(byId.get('opencode')).toMatchObject({
      configPath: '/home/demo/.xdg/opencode/opencode.json',
      format: 'opencode-json'
    })
  })

  it('discovers stdio and remote MCP servers across Claude, VS Code, OpenCode, and Codex and dedupes placements', async () => {
    const root = await makeTempDir()
    const claudePath = path.join(root, 'claude.json')
    const vscodePath = path.join(root, 'vscode.json')
    const opencodePath = path.join(root, 'opencode.json')
    const codexPath = path.join(root, 'codex.toml')

    await fs.promises.writeFile(
      claudePath,
      JSON.stringify({
        mcpServers: {
          filesystem: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
            env: { NODE_ENV: 'production' }
          },
          incomplete: { description: 'Missing command and url' }
        }
      })
    )

    await fs.promises.writeFile(
      vscodePath,
      JSON.stringify({
        servers: {
          'fs-alias': {
            type: 'stdio',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
            env: { NODE_ENV: 'production' }
          },
          linear: {
            url: 'https://mcp.linear.app/sse',
            type: 'sse',
            headers: { Authorization: 'Bearer token' }
          }
        }
      })
    )

    await fs.promises.writeFile(
      opencodePath,
      JSON.stringify({
        mcp: {
          context7: {
            type: 'remote',
            url: 'https://mcp.context7.com/mcp/'
          },
          localShell: {
            type: 'local',
            command: ['uvx', 'mcp-shell'],
            environment: { LOG_LEVEL: 'info' }
          }
        }
      })
    )

    await fs.promises.writeFile(
      codexPath,
      `[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n[mcp_servers.sqlite]\ncommand = "uvx"\nargs = ["mcp-sqlite"]\n`
    )

    const result = await discoverLocalMcpServers({
      home: root,
      sources: [
        { id: 'claude', name: 'Claude Code', configPath: claudePath, format: 'json-mcpServers' },
        { id: 'vscode', name: 'VS Code', configPath: vscodePath, format: 'vscode-json' },
        { id: 'opencode', name: 'OpenCode', configPath: opencodePath, format: 'opencode-json' },
        { id: 'codex', name: 'Codex', configPath: codexPath, format: 'codex-toml' }
      ],
      existingServers: [
        {
          name: 'existing-linear',
          type: 'sse',
          baseUrl: 'https://mcp.linear.app/sse',
          headers: { Authorization: 'Bearer token' }
        }
      ]
    })

    expect(result).toHaveLength(5)
    expect(result.find((item) => item.name === 'linear')).toMatchObject({
      type: 'sse',
      status: 'installed'
    })

    const filesystem = result.find((item) => item.name === 'filesystem')
    expect(filesystem).toMatchObject({
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      status: 'available'
    })
    expect(filesystem?.placements.map((p) => p.sourceName)).toEqual(['Claude Code', 'VS Code'])

    const context7 = result.find((item) => item.name === 'context7')
    expect(context7?.placements.map((p) => p.sourceName)).toEqual(['OpenCode', 'Codex'])

    const localShell = result.find((item) => item.name === 'localShell')
    expect(localShell).toMatchObject({
      type: 'stdio',
      command: 'uvx',
      args: ['mcp-shell'],
      env: { LOG_LEVEL: '••••••••' }
    })

    const sqlite = result.find((item) => item.name === 'sqlite')
    expect(sqlite).toMatchObject({ type: 'stdio', command: 'uvx', args: ['mcp-sqlite'] })
  })

  it('skips malformed JSON and TOML files cleanly without failing the scan', async () => {
    const root = await makeTempDir()
    const badJson = path.join(root, 'bad.json')
    const badToml = path.join(root, 'bad.toml')
    await fs.promises.writeFile(badJson, '{bad json')
    await fs.promises.writeFile(badToml, '[broken\ntoml =')

    const result = await discoverLocalMcpServers({
      home: root,
      existingServers: [],
      sources: [
        { id: 'bad-json', name: 'Claude Code', configPath: badJson, format: 'json-mcpServers' },
        { id: 'bad-toml', name: 'Codex', configPath: badToml, format: 'codex-toml' },
        { id: 'missing', name: 'Cursor', configPath: path.join(root, 'missing.json'), format: 'json-mcpServers' }
      ]
    })

    expect(result).toEqual([])
  })

  it('distinguishes servers by env, cwd, headers, and case-sensitive paths instead of installed name collisions', async () => {
    const root = await makeTempDir()
    const claudePath = path.join(root, 'claude.json')
    const codexPath = path.join(root, 'codex.toml')

    await fs.promises.writeFile(
      claudePath,
      JSON.stringify({
        mcpServers: {
          filesystem: {
            command: 'npx',
            args: ['mcp-fs'],
            env: { ROOT: '/work/b' },
            cwd: '/work/b'
          },
          mixedCaseA: {
            type: 'streamableHttp',
            url: 'https://API.Example.com/Mcp/Alpha?Env=Prod',
            headers: { 'X-Tenant': 'alpha' }
          },
          mixedCaseB: {
            type: 'streamableHttp',
            url: 'https://api.example.com/mcp/alpha?Env=Prod',
            headers: { 'X-Tenant': 'alpha' }
          }
        }
      })
    )

    await fs.promises.writeFile(
      codexPath,
      [
        '[mcp_servers.filesystem]',
        'command = "npx"',
        'args = ["mcp-fs"]',
        'cwd = "/work/a"',
        '[mcp_servers.filesystem.env]',
        'ROOT = "/work/a"',
        '',
        '[mcp_servers.secureApi]',
        'url = "https://api.example.com/v1"',
        'bearer_token_env_var = "CODEX_API_TOKEN"',
        '[mcp_servers.secureApi.env_http_headers]',
        'X-Workspace = "CODEX_WORKSPACE_KEY"'
      ].join('\n')
    )

    const result = await discoverLocalMcpServers({
      home: root,
      sources: [
        { id: 'claude', name: 'Claude Code', configPath: claudePath, format: 'json-mcpServers' },
        { id: 'codex', name: 'Codex', configPath: codexPath, format: 'codex-toml' }
      ],
      existingServers: [
        // Same name "filesystem" with different command does NOT suppress import.
        { name: 'filesystem', type: 'stdio', command: 'other-cmd' },
        // Same baseUrl without the Codex manual env auth headers does NOT suppress secureApi.
        { name: 'secureApi', type: 'streamableHttp', baseUrl: 'https://api.example.com/v1' },
        // Different header value does NOT match mixedCaseA.
        {
          name: 'mixedCaseA',
          type: 'streamableHttp',
          baseUrl: 'https://api.example.com/Mcp/Alpha?Env=Prod',
          headers: { 'X-Tenant': 'other' }
        }
      ]
    })

    // None of these collapse into each other or match the mismatched installed servers.
    expect(result).toHaveLength(5)
    expect(result.every((item) => item.status === 'available')).toBe(true)

    const secureApi = result.find((item) => item.name === 'secureApi')
    expect(secureApi?.manualAuthEnvVars).toEqual(['CODEX_API_TOKEN', 'CODEX_WORKSPACE_KEY'])
    expect(secureApi?.id).toMatch(/^local-mcp-[a-f0-9]{12}$/)

    // Persisting reference = candidate.id marks the Codex manual-auth candidate installed even after user adds Authorization headers.
    const afterImport = await discoverLocalMcpServers({
      home: root,
      sources: [{ id: 'codex', name: 'Codex', configPath: codexPath, format: 'codex-toml' }],
      existingServers: [
        {
          name: 'secureApi',
          type: 'streamableHttp',
          baseUrl: 'https://api.example.com/v1',
          headers: { Authorization: 'Bearer user-token' },
          reference: secureApi!.id
        }
      ]
    })
    expect(afterImport.find((item) => item.name === 'secureApi')).toMatchObject({
      id: secureApi!.id,
      status: 'installed'
    })

    // Changing bearer_token_env_var yields a new candidate ID so it becomes available again.
    await fs.promises.writeFile(
      codexPath,
      [
        '[mcp_servers.secureApi]',
        'url = "https://api.example.com/v1"',
        'bearer_token_env_var = "CODEX_NEW_TOKEN"',
        '[mcp_servers.secureApi.env_http_headers]',
        'X-Workspace = "CODEX_WORKSPACE_KEY"'
      ].join('\n')
    )
    const afterEnvChange = await discoverLocalMcpServers({
      home: root,
      sources: [{ id: 'codex', name: 'Codex', configPath: codexPath, format: 'codex-toml' }],
      existingServers: [
        {
          name: 'secureApi',
          type: 'streamableHttp',
          baseUrl: 'https://api.example.com/v1',
          reference: secureApi!.id
        }
      ]
    })
    expect(afterEnvChange.find((item) => item.name === 'secureApi')).toMatchObject({
      status: 'available',
      manualAuthEnvVars: ['CODEX_NEW_TOKEN', 'CODEX_WORKSPACE_KEY']
    })
    expect(afterEnvChange.find((item) => item.name === 'secureApi')?.id).not.toBe(secureApi!.id)
  })

  it('does not let stale reference hide changed ordinary or manual-auth server configurations', async () => {
    const root = await makeTempDir()
    const claudePath = path.join(root, 'claude.json')
    const codexPath = path.join(root, 'codex.toml')

    await fs.promises.writeFile(
      claudePath,
      JSON.stringify({
        mcpServers: {
          docs: {
            type: 'streamableHttp',
            url: 'https://docs.example.com/mcp'
          }
        }
      })
    )

    await fs.promises.writeFile(
      codexPath,
      [
        '[mcp_servers.secureApi]',
        'url = "https://api.example.com/v1"',
        'bearer_token_env_var = "CODEX_API_TOKEN"',
        '',
        '[mcp_servers.secureStdio]',
        'command = "npx"',
        'args = ["secure-mcp"]',
        'bearer_token_env_var = "CODEX_STDIO_TOKEN"'
      ].join('\n')
    )

    const initial = await discoverLocalMcpServers({
      home: root,
      sources: [
        { id: 'claude', name: 'Claude Code', configPath: claudePath, format: 'json-mcpServers' },
        { id: 'codex', name: 'Codex', configPath: codexPath, format: 'codex-toml' }
      ],
      existingServers: []
    })

    const docs = initial.find((item) => item.name === 'docs')!
    const secureApi = initial.find((item) => item.name === 'secureApi')!
    const secureStdio = initial.find((item) => item.name === 'secureStdio')!

    const afterEdits = await discoverLocalMcpServers({
      home: root,
      sources: [
        { id: 'claude', name: 'Claude Code', configPath: claudePath, format: 'json-mcpServers' },
        { id: 'codex', name: 'Codex', configPath: codexPath, format: 'codex-toml' }
      ],
      existingServers: [
        // Ordinary HTTP server edited to a different URL must NOT suppress re-import even with reference retained.
        {
          name: 'docs',
          type: 'streamableHttp',
          baseUrl: 'https://docs.edited.example.com/mcp',
          reference: docs.id
        },
        // Manual-auth HTTP server edited to a different URL also becomes available again.
        {
          name: 'secureApi',
          type: 'streamableHttp',
          baseUrl: 'https://api.changed.example.com/v1',
          headers: { Authorization: 'Bearer token' },
          reference: secureApi.id
        },
        // Manual-auth stdio server edited to a different command becomes available again.
        {
          name: 'secureStdio',
          type: 'stdio',
          command: 'uvx',
          args: ['secure-mcp'],
          env: { CODEX_STDIO_TOKEN: 'secret' },
          reference: secureStdio.id
        }
      ]
    })

    expect(afterEdits.every((item) => item.status === 'available')).toBe(true)
  })
})
