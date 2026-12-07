/**
 * Regression for mcp-servers-3: read_source's sensitive-file blocklist must cover all
 * dotenv variants and private-key/cert material, not just `.env`/`.env.local`.
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { Client } from '@modelcontextprotocol/client'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { net, shell } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const desktopRegion = vi.hoisted(() => ({
  getEdition: () => 'global' as const,
  takeStartupCredentials: vi.fn<() => CherryAccountCredentials | null>(),
  resetToSystemEdition: vi.fn(),
  resolveLoginEdition: () => 'global' as const
}))

const mocks = vi.hoisted(() => ({
  agentCreate: vi.fn(),
  applicationGetPath: vi.fn(),
  mcpList: vi.fn(),
  providerGetById: vi.fn(),
  diagnoseEndpoint: vi.fn(),
  doctorRun: vi.fn()
}))

vi.mock('systeminformation', () => ({
  uuid: vi.fn(async () => ({ os: 'abcdef12123456789abc1234567890ab', hardware: '', macs: [] }))
}))

vi.mock('@main/services/DesktopRegionService', () => ({ desktopRegionService: desktopRegion }))

vi.mock('@application', async () => {
  const base = (await import('@test-mocks/main/application')).mockApplicationFactory({
    NetworkService: { diagnoseEndpoint: mocks.diagnoseEndpoint },
    DoctorService: { run: mocks.doctorRun }
  } as never)
  return {
    ...base,
    application: {
      ...base.application,
      getPath: mocks.applicationGetPath
    }
  }
})

vi.mock('@main/ai/agents/createAgent', () => ({
  createAgent: mocks.agentCreate
}))

vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: { list: mocks.mcpList }
}))

vi.mock('@data/services/ProviderService', () => ({
  providerService: { getByProviderId: mocks.providerGetById }
}))

import { connectMcpTestClient } from '@test-helpers/mcp/client'

import { application } from '@application'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import type { AssistantToolName } from '@main/ai/toolApproval/assistantToolNames'
import {
  type CherryAccountCredentials,
  cherryAccountCredentialStore
} from '@main/services/cherryCloud/CherryAccountCredentialStore'
import { CherryCloudLoopbackCallback } from '@main/services/cherryCloud/CherryCloudLoopbackCallback'
import { CherryCloudService } from '@main/services/cherryCloud/CherryCloudService'
import { createDeviceKeyPair } from '@main/services/cherryCloud/crypto'
import { NetworkService } from '@main/services/network'
import * as probes from '@main/services/network/probes'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { UniqueModelId } from '@shared/data/types/model'
import { isAllowedNavigationPath } from '@shared/utils/navigationPath'

import { createAssistantServer, isBlockedSourceFile } from '../assistant'

const SUPPORT_ASSISTANT_TOOL_NAMES = resolveAgentCapabilities({
  configuration: { builtin_role: BUILTIN_AGENT_ROLE.SUPPORT }
}).hostTools?.tools

const temporaryDirectories: string[] = []
const clients: Client[] = []

function writeProductManifest(content: string): void {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-assistant-manifest-'))
  temporaryDirectories.push(directory)
  const manifestPath = path.join(directory, 'product-manifest.json')
  fs.writeFileSync(manifestPath, content, 'utf-8')
  mocks.applicationGetPath.mockImplementation((key: string) =>
    key === 'feature.agents.assistant.manifest.file' ? manifestPath : '/mock/unrelated-path'
  )
}

async function connectAssistantClient(
  enabledToolNames?: readonly AssistantToolName[],
  defaultModel?: UniqueModelId
): Promise<Client> {
  const client = await connectMcpTestClient(() => createAssistantServer(defaultModel, enabledToolNames))
  clients.push(client)
  return client
}

async function callTool(name: string, args: Record<string, unknown>, client?: Client) {
  return (client ?? (await connectAssistantClient())).callTool({ name, arguments: args })
}

function toolResultText(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content
  return content[0]?.type === 'text' ? (content[0].text ?? '') : ''
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

beforeEach(() => {
  MockMainCacheServiceUtils.resetMocks()
  MockMainPreferenceServiceUtils.resetMocks()
  mocks.agentCreate.mockReset()
  mocks.applicationGetPath.mockReset()
  mocks.applicationGetPath.mockReturnValue('/mock/product-manifest.json')
  mocks.mcpList.mockReset()
  mocks.providerGetById.mockReset()
  mocks.diagnoseEndpoint.mockReset()
  mocks.doctorRun.mockReset()
  mocks.mcpList.mockReturnValue({ items: [] })
})

describe('product_info', () => {
  it('returns a compact current-package manifest index through its registered path', async () => {
    const manifest = {
      schemaVersion: 1,
      package: { name: 'CherryStudio', version: '2.0.0-dev' },
      routes: { primary: [], all: [] },
      extraFutureField: { preserved: true }
    }
    writeProductManifest(JSON.stringify(manifest))
    const client = await connectAssistantClient()

    const result = await client.callTool({ name: 'product_info', arguments: { source: 'manifest' } })

    expect(JSON.parse(toolResultText(result))).toEqual({
      runtimeVersion: '1.0.0',
      manifestVersion: '2.0.0-dev',
      sections: ['package', 'routes', 'extraFutureField']
    })
  })

  it('reads one requested manifest section and supports an explicit full-manifest fallback', async () => {
    const manifest = {
      schemaVersion: 1,
      package: { name: 'CherryStudio', version: '2.0.0-dev' },
      routes: { primary: [{ id: 'agents', path: '/app/agents' }], all: ['/app/agents'] }
    }
    writeProductManifest(JSON.stringify(manifest))
    const client = await connectAssistantClient()

    const routes = await client.callTool({
      name: 'product_info',
      arguments: { source: 'manifest', section: 'routes' }
    })
    const all = await client.callTool({
      name: 'product_info',
      arguments: { source: 'manifest', section: 'all' }
    })

    expect(JSON.parse(toolResultText(routes))).toEqual({
      runtimeVersion: '1.0.0',
      manifestVersion: '2.0.0-dev',
      section: 'routes',
      data: manifest.routes
    })
    expect(JSON.parse(toolResultText(all))).toEqual({
      runtimeVersion: '1.0.0',
      manifestVersion: '2.0.0-dev',
      section: 'all',
      manifest
    })
  })

  it('rejects a manifest section that is not present in the installed package', async () => {
    writeProductManifest(JSON.stringify({ schemaVersion: 1, package: { version: '2.0.0-dev' } }))
    const client = await connectAssistantClient()

    const result = await client.callTool({
      name: 'product_info',
      arguments: { source: 'manifest', section: 'removed-feature' }
    })

    expect(result.isError).toBe(true)
    expect(toolResultText(result)).toContain('Unknown product manifest section')
  })

  it('rejects a package manifest containing invalid JSON', async () => {
    writeProductManifest('{not-json')
    const client = await connectAssistantClient()

    const result = await client.callTool({ name: 'product_info', arguments: { source: 'manifest' } })

    expect(result.isError).toBe(true)
    expect(toolResultText(result)).toContain('Product manifest contains invalid JSON')
  })

  it('does not expose the installed manifest path when the package asset is unavailable', async () => {
    mocks.applicationGetPath.mockReturnValue('/private/install/resources/product-manifest.json')
    const client = await connectAssistantClient()

    const result = await client.callTool({ name: 'product_info', arguments: { source: 'manifest' } })

    expect(result.isError).toBe(true)
    expect(toolResultText(result)).toContain('Product manifest is unavailable')
    expect(toolResultText(result)).not.toContain('/private/install')
  })

  it('rejects manifests that do not satisfy the supported schema', async () => {
    const client = await connectAssistantClient()

    for (const manifest of [null, { schemaVersion: 2, package: { version: '2.0.0' } }, { schemaVersion: 1 }]) {
      writeProductManifest(JSON.stringify(manifest))
      const result = await client.callTool({ name: 'product_info', arguments: { source: 'manifest' } })
      expect(result.isError).toBe(true)
      expect(toolResultText(result)).toContain('Product manifest schema is invalid')
    }

    writeProductManifest(JSON.stringify({ schemaVersion: 1, package: { version: '  ' } }))
    const emptyVersionResult = await client.callTool({ name: 'product_info', arguments: { source: 'manifest' } })
    expect(emptyVersionResult.isError).toBe(true)
    expect(toolResultText(emptyVersionResult)).toContain('Product manifest schema is invalid')
  })

  it('rejects arbitrary path and URL arguments', async () => {
    writeProductManifest(JSON.stringify({ schemaVersion: 1, package: { version: '2.0.0-dev' } }))
    const client = await connectAssistantClient()

    for (const extra of [{ path: '/tmp/secret' }, { url: 'https://example.com' }]) {
      const result = await client.callTool({
        name: 'product_info',
        arguments: { source: 'manifest', ...extra }
      })
      expect(result.isError).toBe(true)
      expect(toolResultText(result)).toContain('Input validation error')
    }
  })

  it('rejects sources other than the installed manifest', async () => {
    writeProductManifest(JSON.stringify({ schemaVersion: 1, package: { version: '2.0.0-dev' } }))
    const client = await connectAssistantClient()

    const result = await client.callTool({
      name: 'product_info',
      arguments: { source: 'release_notes' }
    })

    expect(result.isError).toBe(true)
    expect(toolResultText(result)).toContain('Input validation error')
  })
})

describe('navigate', () => {
  it('uses current package routes instead of a duplicated route table', async () => {
    writeProductManifest(
      JSON.stringify({
        schemaVersion: 1,
        package: { version: '2.0.0-dev' },
        routes: {
          all: ['/settings', '/settings/provider', '/settings/mcp/$', '/app/code', '/app/mini-app/$appId']
        }
      })
    )
    const client = await connectAssistantClient()

    const currentRoute = await client.callTool({ name: 'navigate', arguments: { path: '/app/code' } })
    const dynamicRoute = await client.callTool({ name: 'navigate', arguments: { path: '/app/mini-app/example' } })
    const removedRoute = await client.callTool({ name: 'navigate', arguments: { path: '/app/openclaw' } })
    const unknownSettingsRoute = await client.callTool({
      name: 'navigate',
      arguments: { path: '/settings/not-in-this-package' }
    })

    expect(currentRoute.isError).not.toBe(true)
    expect(toolResultText(currentRoute)).toContain('/app/code')
    expect(dynamicRoute.isError).not.toBe(true)
    expect(removedRoute.isError).toBe(true)
    expect(unknownSettingsRoute.isError).toBe(true)
  })
})

describe('apply_setting', () => {
  it('updates the v2 theme preference', async () => {
    const result = await callTool('apply_setting', { setting: 'theme', value: 'dark' })

    expect(result.isError).not.toBe(true)
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('ui.theme_mode')).toBe('dark')
  })

  it('rejects settings outside the narrow whitelist', async () => {
    const result = await callTool('apply_setting', { setting: 'launch_on_boot', value: 'true' })

    expect(result.isError).toBe(true)
  })

  it('rejects a value outside the setting allowlist without writing it', async () => {
    const result = await callTool('apply_setting', { setting: 'theme', value: 'neon' })

    expect(result.isError).toBe(true)
    expect(toolResultText(result)).toContain("Value 'neon' is not valid for setting 'theme'")
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('ui.theme_mode')).not.toBe('neon')
  })
})

describe('create_agent', () => {
  it('is listed for the default Assistant capability set', async () => {
    const client = await connectAssistantClient()

    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['create_agent', 'create_assistant', 'update_agent'])
    )
  })

  it('is neither listed nor callable for the Support capability set', async () => {
    const client = await connectAssistantClient(SUPPORT_ASSISTANT_TOOL_NAMES)

    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain('create_agent')
    await expect(
      client.callTool({ name: 'create_agent', arguments: { name: 'Reviewer', instructions: 'Review code.' } })
    ).rejects.toThrow('create_agent')
    expect(mocks.agentCreate).not.toHaveBeenCalled()
  })
})

describe('prepare_diagnostic_report', () => {
  it('returns an editable normalized draft without performing submission', async () => {
    const client = await connectAssistantClient()
    const output = { ok: true, description: 'first\r\nsecond\r\nthird' }

    const result = await client.callTool({
      name: 'prepare_diagnostic_report',
      arguments: { description: '  first\nsecond\rthird  ' }
    })

    expect(result.structuredContent).toEqual(output)
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(output) }])
    expect(result.isError).not.toBe(true)
  })

  it('accepts a description at the normalized UTF-8 byte limit', async () => {
    const client = await connectAssistantClient(SUPPORT_ASSISTANT_TOOL_NAMES)
    const description = 'a'.repeat(4096)

    const result = await client.callTool({ name: 'prepare_diagnostic_report', arguments: { description } })

    expect(result.structuredContent).toEqual({ ok: true, description })
  })

  it.each([
    ['blank description', { description: '  \r\n  ' }],
    ['description above the normalized UTF-8 byte limit', { description: `${'a'.repeat(4094)}\na` }],
    ['non-string description', { description: 42 }],
    ['unexpected input property', { description: 'details', submit: true }]
  ])('rejects %s', async (_case, args) => {
    const client = await connectAssistantClient(SUPPORT_ASSISTANT_TOOL_NAMES)

    const result = await client.callTool({ name: 'prepare_diagnostic_report', arguments: args })

    expect(result.isError).toBe(true)
  })
})

describe('isBlockedSourceFile', () => {
  it('blocks every dotenv variant (except the .env.example template)', () => {
    for (const name of ['.env', '.env.local', '.env.production', '.env.development.local', '.ENV', '.Env.Staging']) {
      expect(isBlockedSourceFile(name)).toBe(true)
    }
    expect(isBlockedSourceFile('.env.example')).toBe(false)
  })

  it('blocks credentials and SSH private keys', () => {
    for (const name of ['credentials.json', 'id_rsa', 'id_dsa', 'id_ed25519', 'id_ecdsa']) {
      expect(isBlockedSourceFile(name)).toBe(true)
    }
  })

  it('blocks private-key / cert material by extension (case-insensitive)', () => {
    for (const name of ['server.key', 'cert.pem', 'bundle.p12', 'store.PFX']) {
      expect(isBlockedSourceFile(name)).toBe(true)
    }
  })

  it('allows ordinary source files', () => {
    for (const name of ['index.ts', 'README.md', 'package.json', 'env.ts']) {
      expect(isBlockedSourceFile(name)).toBe(false)
    }
  })
})

describe('isAllowedNavigationPath', () => {
  const allowedRoutes = [
    '/settings',
    '/settings/provider',
    '/settings/mcp/$',
    '/settings/mcp/settings/$serverId',
    '/app/agents',
    '/app/mini-app/$appId',
    '/app/chat'
  ]

  it('allows exact routes and manifest-declared dynamic routes', () => {
    expect(isAllowedNavigationPath('/app/agents', allowedRoutes)).toBe(true)
    expect(isAllowedNavigationPath('/app/mini-app/example', allowedRoutes)).toBe(true)
    expect(isAllowedNavigationPath('/app/chat', allowedRoutes)).toBe(true)
    expect(isAllowedNavigationPath('/settings/provider', allowedRoutes)).toBe(true)
    expect(isAllowedNavigationPath('/settings/mcp/example/details', allowedRoutes)).toBe(true)
    expect(isAllowedNavigationPath('/settings/mcp/settings/server-1', allowedRoutes)).toBe(true)
  })

  it('blocks undeclared descendants, removed routes, and prefix lookalikes', () => {
    expect(isAllowedNavigationPath('/', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/store', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/app', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/app/agents/assistant-1', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/app/mini-app/example/details', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/app/library', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/app/openclaw', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/settings/not-in-this-package', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/openclaw', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/agents', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/agents-legacy', allowedRoutes)).toBe(false)
    expect(isAllowedNavigationPath('/settings/provider?tab=models', allowedRoutes)).toBe(false)
  })
})

describe('diagnose mcp_status', () => {
  it('redacts authenticated MCP URLs to origin only', async () => {
    mocks.mcpList.mockReturnValue({
      items: [
        {
          id: 'private-mcp',
          name: 'Private MCP',
          type: 'streamableHttp',
          isActive: true,
          command: undefined,
          baseUrl: 'https://user:password@mcp.example:8443/api?token=secret#fragment'
        }
      ]
    })

    const text = toolResultText(await callTool('diagnose', { action: 'mcp_status' }))
    const status = JSON.parse(text) as { servers: Array<{ baseUrl?: string }> }

    expect(status.servers[0]?.baseUrl).toBe('https://mcp.example:8443')
    expect(text).not.toContain('user')
    expect(text).not.toContain('password')
    expect(text).not.toContain('/api')
    expect(text).not.toContain('token=secret')
  })
})

describe('diagnose config', () => {
  it('reports the quick model used by topic naming', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.model_id', 'openai::gpt-4o-mini')

    const config = JSON.parse(toolResultText(await callTool('diagnose', { action: 'config' }))) as Record<
      string,
      unknown
    >

    expect(config.quickModel).toEqual({
      id: 'openai::gpt-4o-mini',
      provider: 'openai',
      modelId: 'gpt-4o-mini'
    })
  })

  it('redacts assistant-visible proxy values to origin only', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue(
      'app.proxy.url',
      'http://user:pass@proxy.example:8080/path?token=secret'
    )

    const text = toolResultText(await callTool('diagnose', { action: 'config' }))
    const config = JSON.parse(text) as { proxy?: string }

    expect(config.proxy).toBe('http://proxy.example:8080')
    expect(text).not.toContain('user')
    expect(text).not.toContain('pass')
    expect(text).not.toContain('token=secret')
    expect(text).not.toContain('/path')
  })
})

describe('diagnose health', () => {
  const endpoint = 'https://endpoint-user:endpoint-pass@api.example:8443/v1/chat?endpoint-token=secret#fragment'
  const ok = { status: 'ok', durationMs: 12 }

  function mockProvider() {
    mocks.providerGetById.mockReturnValue({
      apiKeys: [{ id: 'key-1' }],
      defaultChatEndpoint: 'chat',
      endpointConfigs: { chat: { baseUrl: endpoint } }
    })
  }

  async function diagnoseHealth(providerId: string): Promise<string> {
    return toolResultText(await callTool('diagnose', { action: 'health', provider_id: providerId }))
  }

  it('requires a provider id', async () => {
    const result = await callTool('diagnose', { action: 'health' })

    expect(result.isError).toBe(true)
    expect(mocks.diagnoseEndpoint).not.toHaveBeenCalled()
  })

  it('reports the layered verdict with only the endpoint origin', async () => {
    mockProvider()
    mocks.diagnoseEndpoint.mockResolvedValue({
      endpointId: 'provider:health-success',
      host: 'api.example',
      dns: ok,
      tls: ok,
      proxy: { effective: 'PROXY corp-proxy.internal:3128', configuredMode: 'system' },
      http: { ...ok, data: { status: 401 } },
      verdict: 'reachable'
    })

    const text = await diagnoseHealth('health-success')
    const health = JSON.parse(text) as {
      status: string
      host: string
      http: { httpStatus: number }
      proxy: { mode: string }
    }

    expect(health).toMatchObject({
      status: 'reachable',
      host: 'https://api.example:8443',
      http: { httpStatus: 401 },
      proxy: { mode: 'system' }
    })
    expect(mocks.diagnoseEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'provider:health-success', url: endpoint }),
      expect.any(AbortSignal)
    )
    for (const secret of [
      'endpoint-user',
      'endpoint-pass',
      '/v1/chat',
      'endpoint-token=secret',
      'corp-proxy.internal'
    ]) {
      expect(text).not.toContain(secret)
    }
  })

  it('surfaces the failing layer and its code without leaking the URL', async () => {
    mockProvider()
    mocks.diagnoseEndpoint.mockResolvedValue({
      endpointId: 'provider:health-connection-failure',
      host: 'api.example',
      dns: { status: 'failed', durationMs: 5, kind: 'dns', code: 'ENOTFOUND' },
      tls: { status: 'skipped', durationMs: 0, skippedBecause: 'dns_failed' },
      proxy: { effective: 'DIRECT', configuredMode: 'none' },
      http: { status: 'skipped', durationMs: 0, skippedBecause: 'dns_failed' },
      verdict: 'unreachable'
    })

    const health = JSON.parse(await diagnoseHealth('health-connection-failure')) as {
      status: string
      dns: { kind: string; code: string }
    }
    expect(health).toMatchObject({ status: 'unreachable', dns: { kind: 'dns', code: 'ENOTFOUND' } })
  })

  it.each(['cherryin', 'deepseek', 'openai'])('preserves the ordinary %s diagnostic and its 30s cache', async (id) => {
    const base = { providerId: id, host: 'https://api.example:8443' }
    const cache = application.get('CacheService')
    if (id !== 'cherryin') {
      mocks.providerGetById.mockReturnValue({ id, apiKeys: [], endpointConfigs: { chat: { baseUrl: endpoint } } })
      expect(JSON.parse(await diagnoseHealth(id))).toEqual({ ...base, status: 'error', error: 'No API key configured' })
      expect(mocks.diagnoseEndpoint).not.toHaveBeenCalled()
      cache.delete(`assistant:health:${id}`)
    }
    mockProvider()
    const latency = { status: 'ok', latencyMs: 12 }
    const httpStatus = id === 'cherryin' ? 200 : 401
    mocks.diagnoseEndpoint.mockResolvedValue({
      verdict: 'reachable',
      dns: ok,
      tls: ok,
      proxy: { configuredMode: 'system' },
      http: { ...ok, data: { status: httpStatus } }
    })

    const first = await diagnoseHealth(id)
    expect(JSON.parse(first)).toEqual({
      ...base,
      status: 'reachable',
      dns: latency,
      tls: latency,
      proxy: { mode: 'system' },
      http: { ...latency, httpStatus }
    })
    expect(await diagnoseHealth(id)).toBe(first)
    expect(mocks.diagnoseEndpoint).toHaveBeenCalledExactlyOnceWith(
      { id: `provider:${id}`, url: endpoint },
      expect.any(AbortSignal)
    )
    expect(cache.set).toHaveBeenLastCalledWith(
      `assistant:health:${id}`,
      expect.objectContaining({ content: [{ type: 'text', text: first }] }),
      30_000
    )
  })

  it('does not probe a provider without an API key', async () => {
    mocks.providerGetById.mockReturnValue({ apiKeys: [], endpointConfigs: { chat: { baseUrl: endpoint } } })
    const health = JSON.parse(await diagnoseHealth('health-no-key')) as { error: string }
    expect(health.error).toBe('No API key configured')
    expect(mocks.diagnoseEndpoint).not.toHaveBeenCalled()
  })

  it('probes an external-CLI provider that holds no app-side API key', async () => {
    mocks.providerGetById.mockReturnValue({
      apiKeys: [],
      authMethods: ['external-cli'],
      defaultChatEndpoint: 'chat',
      endpointConfigs: { chat: { baseUrl: endpoint } }
    })
    mocks.diagnoseEndpoint.mockResolvedValue({
      endpointId: 'provider:health-external-cli',
      host: 'api.example',
      dns: ok,
      tls: ok,
      proxy: { effective: 'DIRECT', configuredMode: 'none' },
      http: { ...ok, data: { status: 401 } },
      verdict: 'reachable'
    })

    const health = JSON.parse(await diagnoseHealth('health-external-cli')) as {
      status: string
      host: string
      error?: string
    }
    expect(health).toMatchObject({ status: 'reachable', host: 'https://api.example:8443' })
    expect(health.error).toBeUndefined()
  })
})

describe('diagnose managed Cherry health', () => {
  const subscription = 'cherryai-subscription'
  const cloudOrigin = 'https://cloud.cherryai.com'
  const cherryAiOrigin = 'https://api.cherry-ai.com'
  const accountPath = '/api/v1/account'
  const refreshPath = '/api/v1/product-sessions/refresh'
  const expiresAt = '2030-02-01T03:04:05Z'
  const sessionId = randomUUID()
  const accountId = randomUUID()
  const deviceId = randomUUID()
  const netFetch = vi.mocked(net.fetch)
  const privateRefreshToken = 'F'.repeat(42) + 'A'
  const token = (character: string) => character.repeat(42) + 'A'
  const refreshed = (character = 'G') =>
    Response.json({
      token_set: {
        token_type: 'Bearer',
        access_token: token(character),
        refresh_token: token('H'),
        expires_in: 600,
        session_id: sessionId,
        session_expires_at: expiresAt
      }
    })
  const refused = (status: number, code?: string) =>
    Response.json(
      { error: { code: code ?? 'REAUTH_REQUIRED' } },
      { status, headers: code ? { 'Cherry-Error-Code': code } : undefined }
    )
  const account = () =>
    Response.json({
      account: { id: accountId, display_name: 'Private display name' },
      session: { id: sessionId, expires_at: expiresAt },
      device: { id: deviceId },
      entitlements: [
        { plan_id: randomUUID(), plan_name: 'Plus', is_free: false, status: 'active', model_ids: ['plus'] }
      ]
    })
  let service: CherryCloudService
  let client: Client

  beforeEach(async () => {
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', '')
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_CLIENT_SECRET', 'fixture-cloud-client-secret')
    netFetch.mockReset().mockRejectedValue(new Error('Unexpected HTTP request'))
    desktopRegion.takeStartupCredentials.mockReset().mockReturnValue(null)
    CherryCloudService.resetInstances()
    // The PR head still resolves this service through the container.
    MockApplicationUtils.setService('DesktopRegionService', desktopRegion)
    vi.spyOn(cherryAccountCredentialStore, 'replace').mockImplementation(() => undefined)
    vi.spyOn(cherryAccountCredentialStore, 'clearSession').mockImplementation(() => undefined)
    service = new CherryCloudService()
    MockApplicationUtils.setService('CherryCloudService', service)
    await service._doInit()
    client = await connectAssistantClient()
    mocks.providerGetById.mockImplementation((id: string) => ({
      id,
      apiKeys: [],
      endpointConfigs: { chat: { baseUrl: cherryAiOrigin } }
    }))
  })

  afterEach(async () => {
    await service._doStop()
    MockApplicationUtils.resetServices()
    netFetch.mockReset()
    vi.unstubAllEnvs()
  })

  async function diagnose(id = subscription, signal?: AbortSignal) {
    const result = await client.callTool(
      { name: 'diagnose', arguments: { action: 'health', provider_id: id } },
      { signal }
    )
    const text = toolResultText(result)
    expect(result.isError).not.toBe(true)
    expect(text).not.toContain('No API key configured')
    expect(text).not.toContain(accountId)
    expect(text).not.toContain(privateRefreshToken)
    expect(text).not.toContain('Private display name')
    return JSON.parse(text)
  }

  async function restoreAccount() {
    await service._doStop()
    const device = createDeviceKeyPair()
    desktopRegion.takeStartupCredentials.mockReturnValue({
      version: 1,
      devicePublicKey: device.publicKey,
      devicePrivateKey: device.privateKey,
      session: {
        apiOrigin: cloudOrigin,
        refreshToken: privateRefreshToken,
        sessionId,
        deviceId,
        accountId,
        displayName: 'Private display name',
        sessionExpiresAt: Date.parse(expiresAt)
      }
    })
    await service._doInit()
    // Let the startup model sync finish against the default HTTP rejection before scheduling diagnostic replies.
    await service.syncEntitledModelsIfStale().catch(() => undefined)
    netFetch.mockClear()
  }

  async function signInWithFreshToken() {
    await restoreAccount()
    netFetch.mockResolvedValueOnce(refreshed()).mockResolvedValueOnce(account())
    await expect(diagnose()).resolves.toMatchObject({ status: 'ok' })
    netFetch.mockClear()
  }

  function requests() {
    return netFetch.mock.calls.map(([url, init]) => [init?.method, String(url)])
  }

  it('rechecks an uncached sign-out immediately after restoring the account', async () => {
    expect(await diagnose()).toEqual({
      providerId: subscription,
      scope: 'account',
      host: cloudOrigin,
      status: 'error',
      layer: 'auth',
      authPhase: 'signed-out',
      signedOut: true,
      error: 'Sign in to your Cherry account to check your Cherry Cloud account.'
    })
    expect(requests()).toEqual([])

    await restoreAccount()
    netFetch.mockResolvedValueOnce(refreshed()).mockResolvedValueOnce(account())

    expect(await diagnose()).toEqual({
      providerId: subscription,
      scope: 'account',
      host: cloudOrigin,
      status: 'ok',
      layer: 'ok',
      httpStatus: 200,
      refreshed: true,
      hasActivePaidSubscription: true,
      note: 'Verified Cherry Cloud account session only; model inference was not tested.'
    })
    expect(requests()).toEqual([
      ['POST', cloudOrigin + refreshPath],
      ['GET', cloudOrigin + accountPath]
    ])
    expect(new Headers(netFetch.mock.calls[1][1]?.headers).get('Authorization')).toBe(`Bearer ${token('G')}`)
    expect(mocks.diagnoseEndpoint).not.toHaveBeenCalled()
    const cache = application.get('CacheService')
    expect(cache.get).not.toHaveBeenCalledWith(`assistant:health:${subscription}`)
    expect(cache.set).not.toHaveBeenCalledWith(`assistant:health:${subscription}`, expect.anything(), expect.anything())
  })

  it('prompts the user to finish authorization without probing', async () => {
    vi.spyOn(CherryCloudLoopbackCallback, 'open').mockResolvedValue({
      port: 49152,
      dispose: vi.fn(),
      setExpiresAt: vi.fn()
    } as unknown as CherryCloudLoopbackCallback)
    vi.mocked(shell.openExternal).mockResolvedValue(undefined)
    netFetch.mockResolvedValueOnce(
      Response.json(
        {
          authorization_id: randomUUID(),
          authorization_url: 'https://cloud.cherryai.com/desktop/authorize',
          expires_at: new Date(Date.now() + 60_000).toISOString()
        },
        { status: 201 }
      )
    )

    const login = service.startLogin()
    await vi.waitFor(async () => expect((await service.getStatus()).phase).toBe('authorizing'))
    expect(await diagnose()).toMatchObject({
      status: 'error',
      layer: 'auth',
      authPhase: 'authorizing',
      signedOut: false,
      error: 'Complete Cherry account sign-in to check your Cherry Cloud account.'
    })
    expect(requests()).toEqual([['POST', cloudOrigin + '/api/v1/desktop/authorizations']])
    expect(mocks.diagnoseEndpoint).not.toHaveBeenCalled()
    await service.cancelLogin()
    await login
  })

  const offline = new TypeError('net::ERR_INTERNET_DISCONNECTED')
  const timeout = new DOMException('deadline elapsed', 'TimeoutError')
  it.each(
    ['proactive_refresh', 'reactive_refresh'].flatMap((stage) =>
      [401, 503, offline, timeout].map((failure) => ({ stage, failure }))
    )
  )('attributes $stage failure $failure to refresh in MCP output', async ({ stage, failure }) => {
    const proactive = stage === 'proactive_refresh'
    if (proactive) await restoreAccount()
    else {
      await signInWithFreshToken()
      netFetch.mockResolvedValueOnce(refused(401, 'AUTH_REQUIRED'))
    }
    if (typeof failure === 'number')
      netFetch.mockResolvedValueOnce(refused(failure, failure === 401 ? 'AUTH_REQUIRED' : 'SERVICE_UNAVAILABLE'))
    else netFetch.mockRejectedValueOnce(failure)

    const result = await diagnose()
    expect(result).toMatchObject({
      scope: 'account',
      host: cloudOrigin,
      layer: 'session_refresh',
      stage,
      requestId: new Headers(netFetch.mock.calls.at(-1)?.[1]?.headers).get('Cherry-Request-ID'),
      signedOut: failure === 401
    })
    expect(requests()).toEqual(
      proactive
        ? [['POST', cloudOrigin + refreshPath]]
        : [
            ['GET', cloudOrigin + accountPath],
            ['POST', cloudOrigin + refreshPath]
          ]
    )
    if (typeof failure === 'number') {
      expect(result).toMatchObject({ status: 'error', httpStatus: failure })
      expect(result.error.includes('sign in again')).toBe(failure === 401)
    } else {
      expect(result).toMatchObject({
        status: 'unreachable',
        kind: failure === offline ? 'offline' : 'timeout',
        code: failure === offline ? 'ERR_INTERNET_DISCONNECTED' : 'TimeoutError',
        error: 'Network failure while refreshing the Cherry Cloud session.'
      })
    }
    expect(mocks.diagnoseEndpoint).not.toHaveBeenCalled()
  })

  it.each([
    { kind: 'offline', failure: offline },
    { kind: 'timeout', failure: timeout }
  ])('attributes $kind during the account GET to the network layer', async ({ kind, failure }) => {
    await signInWithFreshToken()
    netFetch.mockRejectedValueOnce(failure)

    expect(await diagnose()).toMatchObject({
      status: 'unreachable',
      layer: 'network',
      stage: 'initial',
      kind,
      signedOut: false,
      error: 'Network failure while requesting the Cherry Cloud account.'
    })
    expect(requests()).toEqual([['GET', cloudOrigin + accountPath]])
  })

  it('propagates MCP cancellation through the account HTTP signal', async () => {
    await signInWithFreshToken()
    const controller = new AbortController()
    const aborted = vi.fn()
    netFetch.mockImplementationOnce(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              aborted()
              reject(init.signal?.reason)
            },
            { once: true }
          )
        })
    )
    const probe = diagnose(subscription, controller.signal)
    const didCancel = expect(probe).rejects.toThrow('Cancel account diagnosis')
    await vi.waitFor(() => expect(netFetch).toHaveBeenCalledOnce())
    controller.abort(new Error('Cancel account diagnosis'))
    await didCancel
    await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce())
    expect(requests()).toEqual([['GET', cloudOrigin + accountPath]])
  })

  it.each([true, false])('reports an account endpoint 401 while staying signed in (retry: %s)', async (retry) => {
    await signInWithFreshToken()
    if (retry) netFetch.mockResolvedValueOnce(refused(401, 'AUTH_REQUIRED')).mockResolvedValueOnce(refreshed('J'))
    netFetch.mockResolvedValueOnce(refused(401, retry ? 'AUTH_REQUIRED' : undefined))
    expect(await diagnose()).toMatchObject({
      status: 'error',
      layer: 'server',
      stage: retry ? 'retry' : 'initial',
      httpStatus: 401,
      errorCode: retry ? 'AUTH_REQUIRED' : null,
      refreshed: retry,
      signedOut: false,
      error: 'The Cherry Cloud account endpoint rejected the request.'
    })
    expect(requests()).toEqual(
      retry
        ? [
            ['GET', cloudOrigin + accountPath],
            ['POST', cloudOrigin + refreshPath],
            ['GET', cloudOrigin + accountPath]
          ]
        : [['GET', cloudOrigin + accountPath]]
    )
    expect((await service.getStatus()).phase).toBe('signed-in')
  })

  it('checks CherryAI chat sign-in without probing accounts or endpoints', async () => {
    expect(await diagnose('cherryai')).toEqual({
      providerId: 'cherryai',
      scope: 'chat_sign_in_gate',
      status: 'error',
      layer: 'auth',
      authPhase: 'signed-out',
      host: cherryAiOrigin,
      error: 'Sign in to your Cherry account to use CherryAI chat. Utility tasks are unaffected.'
    })
    expect(mocks.diagnoseEndpoint).not.toHaveBeenCalled()
    expect(requests()).toEqual([])
  })

  it('keeps a signed-in CherryAI endpoint reachable on an anonymous HEAD 401', async () => {
    await restoreAccount()
    const network = new NetworkService()
    const layer = { status: 'ok', durationMs: 12 } as const
    vi.spyOn(network, 'effectiveProxy').mockResolvedValue({ effective: 'DIRECT', configuredMode: 'none' })
    vi.spyOn(probes, 'resolveHost').mockResolvedValue({ ...layer, data: { addresses: ['192.0.2.1'] } })
    vi.spyOn(probes, 'tlsHandshake').mockResolvedValue({
      ...layer,
      data: { issuer: 'test', validTo: expiresAt }
    })
    mocks.diagnoseEndpoint.mockImplementation(network.diagnoseEndpoint.bind(network))
    netFetch.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await diagnose('cherryai')).toMatchObject({
      providerId: 'cherryai',
      status: 'reachable',
      host: cherryAiOrigin,
      http: { status: 'ok', httpStatus: 401 },
      scope: 'endpoint_reachability',
      authVerified: false,
      note: 'Verified endpoint reachability only; chat authorization was not tested.'
    })
    expect(mocks.diagnoseEndpoint).toHaveBeenCalledExactlyOnceWith(
      { id: 'provider:cherryai', url: cherryAiOrigin },
      expect.any(AbortSignal)
    )
    expect(requests()).toEqual([['HEAD', cherryAiOrigin]])
    expect(new Headers(netFetch.mock.calls[0][1]?.headers).has('Authorization')).toBe(false)
  })
})

describe('diagnose doctor', () => {
  it('returns the upload projection of the report, dropping local-only data', async () => {
    mocks.doctorRun.mockResolvedValue({
      status: 'completed',
      report: {
        schemaVersion: 1,
        runId: 'r1',
        tier: 'quick',
        startedAt: 's',
        finishedAt: 'f',
        expiresAt: 'e',
        basics: { version: '2.0.0', userDataPath: '/Users/alice/secret' },
        results: [
          {
            id: 'storage-userdata-location',
            status: 'warn',
            durationMs: 1,
            attribution: 'user-fixable',
            detail: { variant: 'fallback_to_default' },
            actions: [{ kind: 'open_path', path: '/Users/alice/private-action' }],
            devMessage: 'developer trace at /Users/alice/private.log',
            evidence: [
              { key: 'actual', value: '/Users/alice/secret', dataClass: 'local_only' },
              { key: 'configuredUsableNow', value: false, dataClass: 'public' }
            ]
          },
          {
            id: 'runtime-managed-tools',
            status: 'error',
            durationMs: 2,
            message: 'spawn failed at /Users/alice/private-runtime'
          }
        ],
        summary: { pass: 0, warn: 1, fail: 0, skip: 0, error: 1 }
      }
    })
    const text = toolResultText(await callTool('diagnose', { action: 'doctor' }))

    expect(mocks.doctorRun).toHaveBeenCalledWith({ tier: 'quick', subject: { kind: 'global' } })
    expect(JSON.parse(text)).toMatchObject({ summary: { warn: 1 } })
    expect(text).not.toContain('/Users/alice/secret')
    expect(text).not.toContain('/Users/alice/private-action')
    expect(text).not.toContain('/Users/alice/private.log')
    expect(text).not.toContain('/Users/alice/private-runtime')
    expect(text).toContain('configuredUsableNow')
  })

  it('passes a busy outcome through so the model can retry later', async () => {
    mocks.doctorRun.mockResolvedValue({ status: 'busy', runId: 'r9' })
    const text = toolResultText(await callTool('diagnose', { action: 'doctor', tier: 'live' }))
    expect(JSON.parse(text)).toEqual({ status: 'busy', runId: 'r9' })
  })
})
