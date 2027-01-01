import { describe, expect, it } from 'vitest'

import { toManualImportedMcpServerDto } from '@renderer/components/mcp/confirmMcpImportTrust'
import { safeValidateMcpConfig } from '@renderer/types/mcp'
import type { McpServer } from '@shared/data/types/mcpServer'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import { toCreateMcpServerDto, toUpdateMcpServerDto } from '../mcpServerDraft'
import { isExportableMcpServer, serializeMcpServersForExport } from '../mcpTransfer'

function server(name: string, overrides: Partial<McpServer> = {}): McpServer {
  return { id: 'synthetic-id', name, isActive: false, ...overrides }
}

describe('MCP export transfer', () => {
  const kling = server(BuiltinMcpServerNames.kling, {
    type: 'streamableHttp',
    baseUrl: 'https://example.test/kling',
    installSource: 'protocol'
  })

  it('round-trips explicit tool choices through JSON and leaves them out of general edits', () => {
    const toolSettings = { read: { enabled: true, autoApprove: true }, write: { autoApprove: false } }
    const entry = { ...kling, toolSettings }
    const parsed = safeValidateMcpConfig(JSON.parse(serializeMcpServersForExport([entry])))
    if (!parsed.success) throw parsed.error
    expect(toManualImportedMcpServerDto(parsed.data.mcpServers[entry.name], entry.name, 100).toolSettings).toEqual(
      toolSettings
    )
    expect(toUpdateMcpServerDto(entry)).not.toHaveProperty('toolSettings')
  })

  it('exports both protocol HTTP servers when one shares a builtin name', () => {
    const control = server('control', {
      type: 'streamableHttp',
      baseUrl: 'https://example.test/control',
      installSource: 'protocol'
    })
    const payload = JSON.parse(serializeMcpServersForExport([kling, control]))
    expect(payload.mcpServers).toEqual({
      '@cherry/kling': { name: '@cherry/kling', type: 'streamableHttp', url: kling.baseUrl },
      control: { name: 'control', type: 'streamableHttp', url: control.baseUrl }
    })
    expect(safeValidateMcpConfig(payload).success).toBe(true)
  })

  it('preserves both Kling display names and the control through JSON import conversion', () => {
    const payload = JSON.parse(
      serializeMcpServersForExport([
        kling,
        { ...kling, id: 'manual', installSource: 'manual' },
        server('control', { type: 'streamableHttp', baseUrl: 'https://example.test/control', installSource: 'manual' }),
        server('plugin', { installSource: 'plugin' })
      ])
    )
    expect(Object.keys(payload.mcpServers)).toEqual(['@cherry/kling', '@cherry/kling-2', 'control'])
    const parsed = safeValidateMcpConfig(payload)
    if (!parsed.success) throw parsed.error
    const dtos = Object.entries(parsed.data.mcpServers).map(([key, config]) =>
      toManualImportedMcpServerDto(config, key, 100)
    )
    const imported = {
      name: kling.name,
      type: kling.type,
      baseUrl: kling.baseUrl,
      installSource: 'manual',
      isActive: false,
      isTrusted: false
    }
    expect(dtos).toMatchObject([
      imported,
      imported,
      { ...imported, name: 'control', baseUrl: 'https://example.test/control' }
    ])
    expect(dtos[1]).toEqual(dtos[0])
  })

  it.each(['manual', 'protocol', 'ai_assisted'] as const)('exports a lone %s Kling server', (installSource) => {
    const payload = JSON.parse(serializeMcpServersForExport([{ ...kling, installSource }]))
    expect(payload.mcpServers['@cherry/kling'].url).toBe(kling.baseUrl)
    expect(safeValidateMcpConfig(payload).success).toBe(true)
  })

  it('excludes the builtin Kling preset before assigning the protocol server its export key', () => {
    const builtin = server(kling.name, {
      type: 'streamableHttp',
      baseUrl: 'https://example.test/builtin',
      installSource: 'builtin'
    })
    expect(() => serializeMcpServersForExport([builtin])).toThrow('no_exportable_mcp_servers')
    expect(JSON.parse(serializeMcpServersForExport([builtin, kling])).mcpServers).toEqual({
      '@cherry/kling': { name: kling.name, type: 'streamableHttp', url: kling.baseUrl }
    })
  })

  it.each([
    '@cherry/empiriolabs',
    '@cherry/kling',
    '@cherry/kling-cn',
    '@cherry/hypepaper',
    '@cherry/supabird',
    '@cherry/famulor',
    '@cherry/markdownregistry'
  ])('preserves manual HTTP servers named %s', (name) => {
    const manual = server(name, {
      type: 'streamableHttp',
      baseUrl: 'https://example.org/mcp',
      installSource: 'manual'
    })
    expect(isExportableMcpServer(manual)).toBe(true)
    expect(isExportableMcpServer({ ...manual, installSource: 'builtin' })).toBe(false)
  })

  it.each([
    '@cherry/empiriolabs',
    '@cherry/kling',
    '@cherry/kling-cn',
    '@cherry/hypepaper',
    '@cherry/supabird',
    '@cherry/famulor',
    '@cherry/markdownregistry'
  ])('rejects %s as an in-memory implementation', (name) => {
    const result = safeValidateMcpConfig({ mcpServers: { [name]: { name, type: 'inMemory' } } })
    expect(result.success).toBe(false)
    const message = result.error?.issues[0].message
    expect(message).toContain('built-in MCP preset that only supports the HTTP')
    expect(message).not.toContain('not a builtin MCP server')
  })

  it('preserves legacy ModelScope servers renamed to a builtin name', () => {
    const legacy = server('@cherry/famulor', {
      type: 'streamableHttp',
      baseUrl: 'https://example.org/mcp',
      provider: 'ModelScope'
    })
    expect(isExportableMcpServer(legacy)).toBe(true)
    expect(isExportableMcpServer({ ...legacy, installSource: 'builtin' })).toBe(false)
    expect(isExportableMcpServer({ ...legacy, type: 'inMemory' })).toBe(false)
    expect(isExportableMcpServer({ ...legacy, provider: 'Famulor' })).toBe(false)
  })

  it('preserves importable configuration and credentials without leaking database or trust fields', () => {
    const content = serializeMcpServersForExport([
      server(' 本地工具 ', {
        type: 'stdio',
        command: 'node',
        args: ['server.js', '--token=synthetic'],
        description: '',
        registryUrl: '',
        env: { TOKEN: 'synthetic-secret', EMPTY: '' },
        headers: { Authorization: 'Bearer synthetic' },
        provider: '',
        providerUrl: '',
        logoUrl: '',
        tags: [],
        longRunning: false,
        timeout: 0,
        dxtVersion: '',
        dxtPath: '/synthetic/package',
        reference: '',
        searchKey: '',
        configSample: { command: 'node', args: [] },
        toolSettings: { write: { enabled: false } },
        shouldConfig: false,
        sortOrder: 3,
        createdAt: '2026-11-03T00:00:00Z',
        updatedAt: '2026-11-03T00:00:00Z',
        installSource: 'ai_assisted',
        isTrusted: true,
        trustedAt: 1,
        installedAt: 2
      }),
      server('遠端', { type: 'sse', baseUrl: 'https://user:synthetic@example.test/sse?key=synthetic' }),
      server('HTTP', { type: 'streamableHttp', baseUrl: 'https://example.test/mcp', headers: { Key: 'secret' } })
    ])
    expect(JSON.parse(content)).toEqual({
      mcpServers: {
        ' 本地工具 ': {
          name: ' 本地工具 ',
          type: 'stdio',
          command: 'node',
          args: ['server.js', '--token=synthetic'],
          description: '',
          registryUrl: '',
          env: { TOKEN: 'synthetic-secret', EMPTY: '' },
          headers: { Authorization: 'Bearer synthetic' },
          provider: '',
          providerUrl: '',
          logoUrl: '',
          tags: [],
          longRunning: false,
          timeout: 0,
          dxtVersion: '',
          dxtPath: '/synthetic/package',
          reference: '',
          searchKey: '',
          configSample: { command: 'node', args: [] },
          toolSettings: { write: { enabled: false } },
          shouldConfig: false
        },
        遠端: { name: '遠端', type: 'sse', url: 'https://user:synthetic@example.test/sse?key=synthetic' },
        HTTP: { name: 'HTTP', type: 'streamableHttp', url: 'https://example.test/mcp', headers: { Key: 'secret' } }
      }
    })
    const validated = safeValidateMcpConfig(JSON.parse(content))
    expect(validated.success).toBe(true)
    if (!validated.success) throw validated.error
    expect(Object.keys(validated.data.mcpServers)).toHaveLength(3)
    for (const record of Object.values(JSON.parse(content).mcpServers)) {
      for (const key of [
        'id',
        'sortOrder',
        'createdAt',
        'updatedAt',
        'isActive',
        'installSource',
        'isTrusted',
        'trustedAt',
        'installedAt',
        'baseUrl'
      ]) {
        expect(record).not.toHaveProperty(key)
      }
    }
  })

  it('preserves runtime transport defaults instead of letting the importer change URL servers to stdio', () => {
    expect(
      JSON.parse(
        serializeMcpServersForExport([
          server('url', { baseUrl: 'https://example.test/mcp' }),
          server('command', { command: 'npx' }),
          server('explicit', { type: 'streamableHttp', baseUrl: 'https://example.test/sse' })
        ])
      ).mcpServers
    ).toEqual({
      url: { name: 'url', type: 'sse', url: 'https://example.test/mcp' },
      command: { name: 'command', type: 'stdio', command: 'npx' },
      explicit: { name: 'explicit', type: 'streamableHttp', url: 'https://example.test/sse' }
    })
  })

  it('excludes all builtin forms before detecting name collisions', () => {
    const builtin = server('same', { type: 'stdio', installSource: 'builtin' })
    expect(isExportableMcpServer(builtin)).toBe(false)
    expect(
      JSON.parse(
        serializeMcpServersForExport([
          builtin,
          server('@cherry/filesystem', { type: 'stdio' }),
          server('same', { type: 'inMemory' }),
          server('same', { command: 'node' })
        ])
      ).mcpServers
    ).toEqual({ same: { name: 'same', type: 'stdio', command: 'node' } })
    expect(() => serializeMcpServersForExport([builtin])).toThrow()
    expect(() => serializeMcpServersForExport([])).toThrow()
  })

  it('exports servers that share a name under distinct keys that re-import as separate servers', () => {
    const payload = JSON.parse(
      serializeMcpServersForExport([
        server('same', { command: 'a' }),
        server('same', { command: 'b' }),
        server('same-2', { command: 'c' })
      ])
    )
    expect(payload.mcpServers).toEqual({
      same: { name: 'same', type: 'stdio', command: 'a' },
      'same-3': { name: 'same', type: 'stdio', command: 'b' },
      'same-2': { name: 'same-2', type: 'stdio', command: 'c' }
    })
    const parsed = safeValidateMcpConfig(payload)
    expect(parsed.success && Object.keys(parsed.data.mcpServers)).toHaveLength(3)
  })

  it('round-trips same-name stdio servers distinguished only by working directory', () => {
    const demo: Partial<McpServer> = { type: 'stdio', command: 'node', args: ['server.js'], installSource: 'manual' }
    const payload = JSON.parse(
      serializeMcpServersForExport([
        server('demo', { ...demo, cwd: '/work/one' }),
        server('demo', { ...demo, cwd: '/work/two' }),
        server('other', { command: 'npx', args: ['-y', 'other'] })
      ])
    )
    expect(payload.mcpServers.other).not.toHaveProperty('cwd')
    const parsed = safeValidateMcpConfig(payload)
    if (!parsed.success) throw parsed.error
    const dtos = Object.entries(parsed.data.mcpServers).map(([key, config]) =>
      toCreateMcpServerDto({ ...config, name: config.name ?? key })
    )
    expect(dtos).toMatchObject([
      { name: 'demo', cwd: '/work/one' },
      { name: 'demo', cwd: '/work/two' },
      { name: 'other' }
    ])
  })

  it('preserves case-distinct names', () => {
    expect(Object.keys(JSON.parse(serializeMcpServersForExport([server('Same'), server('same')])).mcpServers)).toEqual([
      'Same',
      'same'
    ])
  })

  it('refuses proto keys that the importer silently drops but preserves constructor', () => {
    expect(() => serializeMcpServersForExport([server('ordinary'), server('__proto__')])).toThrow()
    const payload = JSON.parse(serializeMcpServersForExport([server('constructor')]))
    expect(Object.hasOwn(payload.mcpServers, 'constructor')).toBe(true)
    expect(payload.mcpServers.constructor).toEqual({ name: 'constructor', type: 'stdio' })
    const parsed = safeValidateMcpConfig(payload)
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(Object.keys(parsed.data.mcpServers)).toEqual(['constructor'])
  })

  it('rejects configuration that cannot pass the unchanged strict importer', () => {
    expect(() => serializeMcpServersForExport([server('bad', { timeout: NaN })])).toThrow()
  })

  it('exports public oauth configuration while stripping clientSecret and empty oauth objects', () => {
    const payload = JSON.parse(
      serializeMcpServersForExport([
        server('oauth-public', {
          type: 'streamableHttp',
          baseUrl: 'https://mcp.example.com/mcp',
          oauth: {
            clientId: 'cid-1',
            clientSecret: 'do-not-export',
            callbackPort: 8080,
            scopes: 'read write',
            authServerMetadataUrl: 'https://auth.example.com/.well-known/openid-configuration'
          }
        }),
        server('oauth-secret-only', {
          type: 'streamableHttp',
          baseUrl: 'https://mcp2.example.com/mcp',
          oauth: {
            clientSecret: 'only-secret'
          }
        })
      ])
    )

    expect(payload.mcpServers['oauth-public'].oauth).toEqual({
      clientId: 'cid-1',
      callbackPort: 8080,
      scopes: 'read write',
      authServerMetadataUrl: 'https://auth.example.com/.well-known/openid-configuration'
    })
    expect(payload.mcpServers['oauth-secret-only']).not.toHaveProperty('oauth')
    expect(safeValidateMcpConfig(payload).success).toBe(true)
  })
})

it('imports legacy tool lists without losing overlapping restrictions', () => {
  const parsed = safeValidateMcpConfig({
    mcpServers: { docs: { command: 'docs', disabledTools: ['write'], disabledAutoApproveTools: ['write', 'edit'] } }
  })
  if (!parsed.success) throw parsed.error
  expect(parsed.data.mcpServers.docs.toolSettings).toEqual({
    write: { enabled: false, autoApprove: false },
    edit: { autoApprove: false }
  })
})

it('exports empty credential slots without vault references or masked hints', () => {
  const output = serializeMcpServersForExport([
    server('sample', {
      type: 'stdio',
      command: 'run',
      args: ['--token', '••••••••1234'],
      configSample: { command: 'run', args: ['--token', '••••••••[1]'] },
      env: { TOKEN: '__cherry_vault_v1__:mcp/x/env/TOKEN' },
      headers: { Authorization: '••••••••' }
    })
  ])
  expect(JSON.parse(output).mcpServers.sample).toMatchObject({
    args: ['--token', ''],
    configSample: { args: ['--token', ''] },
    env: { TOKEN: '' },
    headers: { Authorization: '' }
  })
})

it('keeps masked remote URLs importable without exposing a credential', () => {
  const output = serializeMcpServersForExport([server('remote', { type: 'sse', baseUrl: '••••••••' })])
  expect(JSON.parse(output).mcpServers.remote.url).toBe('https://example.invalid/')
  expect(safeValidateMcpConfig(JSON.parse(output)).success).toBe(true)
})
