import { describe, expect, it } from 'vitest'

import { safeValidateMcpConfig } from '../mcp'

const url = 'https://example.test/mcp'
const baseUrl = 'https://example.test/events'

describe('safeValidateMcpConfig', () => {
  it('wraps the named stdio server from issue #28176 without losing its launch fields', () => {
    const server = { name: 'MCV Single Server', type: 'stdio', command: '/usr/bin/true', args: [] }
    expect(safeValidateMcpConfig(server).data?.mcpServers).toEqual({
      'MCV Single Server': expect.objectContaining(server)
    })
  })

  it.each([
    [{ command: 'npx', args: ['-y', 'demo'] }, 'stdio'],
    [{ type: 'sse', url }, 'sse'],
    [{ type: 'streamableHttp', baseUrl }, 'streamableHttp'],
    [{ type: 'http', url }, 'streamableHttp'],
    [{ type: 'streamablehttp', baseUrl }, 'streamableHttp'],
    [{ url }, 'streamableHttp'],
    [{ baseUrl }, 'sse'],
    [{ url: url + ' ' }, 'streamableHttp'],
    [{ command: 'npx', baseUrl, url }, 'sse']
  ] as const)('normalizes unnamed %j to %s', (server, type) => {
    expect(safeValidateMcpConfig(server).data?.mcpServers).toEqual({
      '': expect.objectContaining({ ...server, type })
    })
  })

  it.each([
    [{}, 'command'],
    [{ name: 'only' }, 'command'],
    [{ command: '   ' }, 'command'],
    [{ type: 'stdio', url }, 'command'],
    [{ type: 'sse', command: 'npx' }, 'url'],
    [{ type: 'streamableHttp', command: 'npx' }, 'url'],
    [{ type: 'sse', url: '   ' }, 'url'],
    [{ type: 'inMemory', name: '@cherry/memory' }, 'type'],
    [{ type: null, url }, 'type'],
    [{ type: '', url }, 'type'],
    [{ url: 123 }, 'url']
  ] as const)('reports the invalid field for %j', (input, field) => {
    expect(safeValidateMcpConfig(input).error?.issues[0].path).toEqual([field])
  })

  it.for([
    { url: '   ' },
    { baseUrl: '', url },
    { type: 'stdio', command: 'npx', unknownField: 1 },
    { url, unknownField: 1 },
    { type: 'inMemory', name: '@cherry/kling' },
    [{ command: 'npx' }],
    null,
    'npx',
    42
  ])('rejects invalid input %j', (input) => {
    expect(safeValidateMcpConfig(input).success).toBe(false)
  })

  it('keeps wrapped servers together and preserves their existing type defaults', () => {
    const mcpServers = { foo: { command: 'npx', args: ['demo'] }, a: { url } }
    expect(safeValidateMcpConfig({ mcpServers }).data?.mcpServers).toEqual({
      foo: expect.objectContaining({ ...mcpServers.foo, type: 'stdio' }),
      a: expect.objectContaining({ url, type: 'stdio' })
    })
  })

  it('rejects the entire map and identifies the invalid entry', () => {
    const mcpServers = { good: { command: 'npx' }, bad: { unknownField: 1 } }
    expect(safeValidateMcpConfig({ mcpServers }).error?.issues[0].path).toEqual(['mcpServers', 'bad'])
  })

  it('reports malformed wrappers at mcpServers', () => {
    expect(safeValidateMcpConfig({ mcpServers: 'invalid' }).error?.issues[0].path).toEqual(['mcpServers'])
  })
})
