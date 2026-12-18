import { describe, expect, it } from 'vitest'

import { safeValidateMcpConfig } from '../mcp'

describe('safeValidateMcpConfig', () => {
  it.each(['@cherry/kling', '@cherry/kling-cn'])('reports the required HTTP transport for %s', (name) => {
    const result = safeValidateMcpConfig({ mcpServers: { [name]: { name, type: 'inMemory' } } })

    expect(result.success).toBe(false)
    expect(result.error?.issues).toMatchObject([
      {
        path: ['mcpServers', name],
        message: expect.stringContaining(
          'built-in MCP preset that only supports the HTTP (streamableHttp) transport type'
        )
      }
    ])
    expect(result.error?.issues[0].message).not.toContain('not a builtin MCP server')
  })

  it('rejects inMemory for a non-builtin server', () => {
    const name = 'custom-server'
    const result = safeValidateMcpConfig({ mcpServers: { [name]: { name, type: 'inMemory' } } })

    expect(result.success).toBe(false)
    expect(result.error?.issues[0].message).toContain('not a builtin MCP server')
  })

  it('accepts inMemory for the built-in memory server', () => {
    const name = '@cherry/memory'
    expect(safeValidateMcpConfig({ mcpServers: { [name]: { name, type: 'inMemory' } } }).success).toBe(true)
  })

  it.each(['@cherry/kling', '@cherry/kling-cn'])('accepts %s over streamable HTTP', (name) => {
    const server = { name, type: 'streamableHttp', url: 'https://example.org/mcp' }
    expect(safeValidateMcpConfig({ mcpServers: { [name]: server } }).success).toBe(true)
  })

  it.each(['@cherry/kling', '@cherry/kling-cn'])(
    'reports the required HTTP transport for %s without a name field',
    (name) => {
      const result = safeValidateMcpConfig({ mcpServers: { [name]: { type: 'inMemory' } } })

      expect(result.success).toBe(false)
      expect(result.error?.issues[0].path).toEqual(['mcpServers', name])
      expect(result.error?.issues[0].message).toContain(
        'built-in MCP preset that only supports the HTTP (streamableHttp) transport type'
      )
    }
  )

  it('rejects inMemory for a non-builtin server without a name field', () => {
    const result = safeValidateMcpConfig({ mcpServers: { 'custom-server': { type: 'inMemory' } } })

    expect(result.success).toBe(false)
    expect(result.error?.issues[0].message).toContain('not a builtin MCP server')
  })

  it('accepts inMemory for the built-in memory server when only the key names it', () => {
    expect(safeValidateMcpConfig({ mcpServers: { '@cherry/memory': { type: 'inMemory' } } }).success).toBe(true)
  })
})
