import { createInstance } from 'i18next'
import { beforeAll, describe, expect, it } from 'vitest'
import { ZodError } from 'zod'

import enUs from '@renderer/i18n/locales/en-us.json'
import zhCn from '@renderer/i18n/locales/zh-cn.json'
import { MCP_CONFIG_VALIDATION_ERRORS, safeValidateMcpConfig } from '@renderer/types/mcp'

import { formatMcpConfigValidationError } from '../mcpServerDraft'

describe.each([
  { lng: 'zh-CN', catalog: zhCn },
  { lng: 'en-US', catalog: enUs }
])('formatMcpConfigValidationError in $lng', ({ lng, catalog }) => {
  const i18n = createInstance()
  const prefix = catalog['settings.mcp.addServer.importFrom.invalid']

  beforeAll(async () => {
    await i18n.init({ lng, fallbackLng: false, keySeparator: false, resources: { [lng]: { translation: catalog } } })
  })

  it('localizes each rejected server and preserves the required transport and paths', () => {
    const names = ['@cherry/kling', '@cherry/kling-cn', 'custom-server']
    const mcpServers = Object.fromEntries(names.map((name) => [name, { name, type: 'inMemory' }]))
    const result = safeValidateMcpConfig({ mcpServers })
    if (result.success) throw new Error('Expected invalid inMemory servers to be rejected')

    const message = formatMcpConfigValidationError(result.error, i18n.t)
    const required = catalog['settings.mcp.addServer.importFrom.inMemoryPresetTransportRequired'].replace(
      '{{transport}}',
      'HTTP (streamableHttp)'
    )
    expect(message).toBe(
      [
        `${prefix}: `,
        `mcpServers.@cherry/kling: ${required}`,
        `mcpServers.@cherry/kling-cn: ${required}`,
        `mcpServers.custom-server: ${catalog['settings.mcp.addServer.importFrom.inMemoryNotBuiltin']}`
      ].join('\n')
    )
    expect(message).toContain('inMemory')
    expect(message).toContain('HTTP (streamableHttp)')
    if (lng === 'zh-CN') expect(message).not.toContain('Server type is inMemory')
  })

  it('localizes a preset without a known transport and leaves unrelated diagnostics intact', () => {
    const error = new ZodError([
      {
        code: 'custom',
        path: ['mcpServers', 'preset'],
        params: { code: MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_PRESET_UNSUPPORTED },
        message: 'Unsupported transport'
      },
      { code: 'custom', path: ['other'], message: 'Other diagnostic' },
      { code: 'invalid_type', expected: 'string', path: ['name'], message: 'Expected a string' }
    ])
    const message = formatMcpConfigValidationError(error, i18n.t)
    expect(message).toBe(
      [
        `${prefix}: `,
        `mcpServers.preset: ${catalog['settings.mcp.addServer.importFrom.inMemoryPresetUnsupported']}`,
        'other: Other diagnostic',
        'name: Expected a string'
      ].join('\n')
    )
  })
})
