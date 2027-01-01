import { describe, expect, it } from 'vitest'

import { safeValidateMcpConfig } from '../mcp'

describe('safeValidateMcpConfig', () => {
  describe.each(['explicit name', 'map key'])('inMemory with %s', (source) => {
    function validate(name: string) {
      const server = source === 'explicit name' ? { name, type: 'inMemory' } : { type: 'inMemory' }
      return safeValidateMcpConfig({ mcpServers: { [name]: server } })
    }

    it.each([
      '@cherry/kling',
      '@cherry/kling-cn',
      '@cherry/hypepaper',
      '@cherry/supabird',
      '@cherry/markdownregistry',
      '@cherry/automatio',
      '@cherry/brewser',
      '@cherry/battle-training'
    ])('reports the required HTTP transport for %s', (name) => {
      const result = validate(name)

      expect(result.success).toBe(false)
      expect(result.error?.issues).toHaveLength(1)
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
      const result = validate(name)

      expect(result.success).toBe(false)
      expect(result.error?.issues[0].message).toContain('not a builtin MCP server')
    })

    it('accepts inMemory for the built-in memory server', () => {
      const name = '@cherry/memory'
      expect(validate(name).success).toBe(true)
    })
  })

  it.each([
    '@cherry/kling',
    '@cherry/kling-cn',
    '@cherry/hypepaper',
    '@cherry/supabird',
    '@cherry/markdownregistry',
    '@cherry/automatio',
    '@cherry/brewser',
    '@cherry/battle-training'
  ])('accepts %s over streamable HTTP', (name) => {
    const server = { name, type: 'streamableHttp', url: 'https://example.org/mcp' }
    expect(safeValidateMcpConfig({ mcpServers: { [name]: server } }).success).toBe(true)
  })
})
