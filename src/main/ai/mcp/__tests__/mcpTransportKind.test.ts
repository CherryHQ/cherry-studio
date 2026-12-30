import { describe, expect, it } from 'vitest'

import type { McpServer } from '@shared/data/types/mcpServer'

import { mcpTransportKind, resolveMcpTransportTarget } from '../mcpTransportKind'

function server(overrides: Partial<McpServer> = {}): McpServer {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'example',
    isActive: true,
    ...overrides
  }
}

describe('resolveMcpTransportTarget', () => {
  it('requires a live plugin binding even if the row resembles a built-in or an external transport', () => {
    const hosted = server({
      type: 'inMemory',
      installSource: 'plugin',
      sourcePluginId: 'cherry.github',
      name: '@cherry/memory',
      command: 'ignored',
      baseUrl: 'https://example.org'
    })
    expect(resolveMcpTransportTarget(hosted)).toEqual({
      kind: 'hosted',
      pluginId: 'cherry.github',
      serverId: hosted.id
    })
    expect(mcpTransportKind({ ...hosted, sourcePluginId: undefined })).toBe('invalid')
    expect(mcpTransportKind({ ...hosted, sourcePluginId: undefined, installSource: 'builtin' })).toBe('inMemory')
  })

  it('narrows flat persisted McpServer configs into discriminated transport targets', () => {
    const remote = resolveMcpTransportTarget(
      server({ baseUrl: 'https://mcp.example.com', headers: { Authorization: 'Bearer x' } })
    )
    expect(remote).toEqual({
      kind: 'url',
      baseUrl: 'https://mcp.example.com',
      headers: { Authorization: 'Bearer x' }
    })

    const stdio = resolveMcpTransportTarget(server({ command: 'npx', args: ['-y', 'demo'], cwd: '/tmp' }))
    expect(stdio).toEqual({
      kind: 'stdio',
      command: 'npx',
      args: ['-y', 'demo'],
      cwd: '/tmp'
    })

    const invalid = resolveMcpTransportTarget(server())
    expect(invalid).toEqual({ kind: 'invalid' })
    expect(mcpTransportKind(server())).toBe('invalid')
  })
})
