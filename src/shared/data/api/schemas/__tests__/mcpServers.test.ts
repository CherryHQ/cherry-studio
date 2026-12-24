import { describe, expect, it } from 'vitest'

import { CreateMcpServerSchema, ImportMcpServersSchema, UpdateMcpServerSchema } from '../mcpServers'

describe('MCP server DTO schemas', () => {
  it.each(['id', 'createdAt', 'updatedAt', 'url'])('rejects unknown or readonly create field %s', (key) => {
    expect(() =>
      CreateMcpServerSchema.parse({
        name: 'server',
        [key]: key === 'url' ? 'https://example.com/mcp' : 'value'
      })
    ).toThrow(/unrecognized/i)
  })

  it.each(['id', 'createdAt', 'updatedAt', 'url'])('rejects unknown or readonly update field %s', (key) => {
    expect(() =>
      UpdateMcpServerSchema.parse({
        name: 'server',
        [key]: key === 'url' ? 'https://example.com/mcp' : 'value'
      })
    ).toThrow(/unrecognized/i)
  })

  it('accepts writable create and update fields', () => {
    const create = CreateMcpServerSchema.parse({
      name: 'server',
      type: 'streamableHttp',
      baseUrl: 'https://example.com/mcp',
      isActive: false,
      tags: ['search'],
      headers: { Authorization: 'Bearer token' }
    })
    expect(create).toEqual({
      name: 'server',
      type: 'streamableHttp',
      baseUrl: 'https://example.com/mcp',
      isActive: false,
      tags: ['search'],
      headers: { Authorization: 'Bearer token' }
    })

    const update = UpdateMcpServerSchema.parse({
      isActive: true,
      toolSettings: { tool: { enabled: false } }
    })
    expect(update).toEqual({
      isActive: true,
      toolSettings: { tool: { enabled: false } }
    })
  })
})

it('accepts legacy imports and bounded nonempty submission keys', () => {
  const servers = [{ name: 'demo' }]
  expect(ImportMcpServersSchema.parse({ servers })).toEqual({ servers })
  const body = { servers, idempotencyKey: 'x'.repeat(128) }
  expect(ImportMcpServersSchema.parse(body)).toEqual(body)
  for (const idempotencyKey of ['', 'x'.repeat(129)]) {
    expect(ImportMcpServersSchema.safeParse({ servers, idempotencyKey }).success).toBe(false)
  }
})
