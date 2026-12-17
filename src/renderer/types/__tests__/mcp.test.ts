import { describe, expect, it } from 'vitest'

import { MCP_CONFIG_VALIDATION_ERRORS, safeValidateMcpConfig } from '../mcp'

describe('safeValidateMcpConfig', () => {
  it.each(['@cherry/kling', '@cherry/kling-cn'])('reports the required HTTP transport for %s', (name) => {
    const result = safeValidateMcpConfig({ mcpServers: { [name]: { name, type: 'inMemory' } } })

    expect(result.success).toBe(false)
    expect(result.error?.issues).toMatchObject([
      {
        path: ['mcpServers', name],
        code: 'custom',
        params: {
          code: MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_PRESET_TRANSPORT_REQUIRED,
          transport: 'HTTP (streamableHttp)'
        },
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
    expect(result.error?.issues[0]).toMatchObject({
      code: 'custom',
      params: { code: MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_NOT_BUILTIN }
    })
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
})
