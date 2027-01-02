import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { McpServer as SdkServer, Server } from '@modelcontextprotocol/server'
import { setupTestDatabase } from '@test-helpers/db'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { callKeyOf } from '@test-helpers/piTestSupport'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import { defineProvider, defineServerPlugin, type ServerPluginContext } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { mcpAutomationHandlers } from '@data/api/handlers/mcpAutomations'
import { mcpServerHandlers } from '@data/api/handlers/mcpServers'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSkillTable } from '@data/db/schemas/agentSkill'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentMcpServerTable } from '@data/db/schemas/assistantRelations'
import { pluginTable } from '@data/db/schemas/plugin'
import { registerSqliteFunctions } from '@data/db/sqliteFunctions'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { AgentSessionDeliveryService } from '@main/ai/agentSession/AgentSessionDeliveryService'
import { McpEventSubscriptionService } from '@main/ai/mcp/events/McpEventSubscriptionService'
import { McpCatalogService } from '@main/ai/mcp/McpCatalogService'
import { McpRuntimeService } from '@main/ai/mcp/McpRuntimeService'
import { registerRemoteMcpSkills } from '@main/ai/mcp/servers/skills'
import { McpTaskService } from '@main/ai/mcp/tasks/McpTaskService'
import { buildAgentMcpServers } from '@main/ai/runtime/agentMcpServers'
import { buildClaudeCodeHooks } from '@main/ai/runtime/claudeCode/hooks'
import { decisionToPermissionResult } from '@main/ai/runtime/claudeCode/ToolApprovalRegistry'
import { createDurableMcp } from '@main/ai/runtime/piDurable/durableMcp'
import { skillService } from '@main/ai/skills/SkillService'
import { createClaudeGate } from '@main/ai/toolApproval/claudeGate'
import { createPiInteractionPorts } from '@main/ai/toolApproval/piToolGate'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import {
  type ClaudeAgentToolPolicySnapshot,
  createClaudeAgentToolPolicySnapshot
} from '@main/ai/tools/adapters/claudeCode/agentTools'
import { BaseService } from '@main/core/lifecycle'
import { mcpHandlers } from '@main/ipc/handlers/mcp'
import { pluginHandlers } from '@main/ipc/handlers/plugin'
import { builtinPluginState } from '@main/services/plugins/builtinPluginState'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import * as registerBuiltinPlugins from '@main/services/plugins/registerBuiltinPlugins'
import * as remoteFetch from '@main/utils/remoteFetch'
import { resolvePluginSkillFolderName } from '@main/utils/skillNaming'
import type { McpServer } from '@shared/data/types/mcpServer'
import { pluginRequestSchemas } from '@shared/ipc/schemas/plugin'

import type { PrepareOfficialPlugin } from '../package/official/OfficialActivation'
import { prepareOfficialServer } from '../package/official/runtime'
import { catalogUrl } from '../package/official/trust'
import { PluginManagerService } from '../PluginManagerService'
import { preparePluginSkillsProjection } from '../projection/skillProjector'
import { officialFixture } from './officialFixture'

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function writeFile(baseDir: string, relPath: string, content: string): void {
  const full = path.join(baseDir, relPath)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content, 'utf-8')
}

async function createSkillsZip(...skillNames: string[]): Promise<Buffer> {
  const zip = new JSZip()
  for (const name of skillNames) {
    zip.file(`skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: Use ${name}\n---\n# ${name}\n`)
  }
  return zip.generateAsync({ type: 'nodebuffer' })
}

function createSamplePackage(
  rootDir: string,
  options?: { version?: string; extraSkill?: boolean; dropFirstSkill?: boolean; name?: string }
): void {
  writeFile(
    rootDir,
    'plugin.json',
    JSON.stringify({
      name: options?.name ?? 'acme-tools',
      version: options?.version ?? '1.0.0',
      description: 'Acme toolkit plugin',
      extensions: {
        'com.cherryai.studio': {
          displayName: 'Acme Tools',
          developerName: 'Acme Corp',
          category: 'Developer Tools'
        }
      }
    })
  )
  if (!options?.dropFirstSkill) {
    writeFile(rootDir, 'skills/lint/SKILL.md', '---\nname: acme-lint\ndescription: Run Acme linter\n---\n# Lint\n')
  }
  if (options?.extraSkill) {
    writeFile(
      rootDir,
      'skills/deploy/SKILL.md',
      '---\nname: acme-deploy\ndescription: Deploy Acme app\n---\n# Deploy\n'
    )
  }
  writeFile(rootDir, 'bin/mcp.js', 'console.log("mcp")')
  writeFile(
    rootDir,
    'mcp.json',
    JSON.stringify({
      mcpServers: {
        docs: {
          type: 'streamable-http',
          url: 'https://docs.acme.example/mcp'
        },
        runner: {
          command: './bin/mcp.js',
          args: ['--data', '${PLUGIN_DATA}'],
          cwd: './bin'
        }
      }
    })
  )
}

describe('PluginManagerService (SQLite integration)', () => {
  const dbh = setupTestDatabase({ vault: true })
  let tempRoot: string
  let manager: PluginManagerService
  let registry: PluginRegistryService
  let restoreClose: () => void
  let closeConnectionsSpy: ReturnType<typeof vi.fn>
  let cleanupRemovedServerSpy: MockInstance<McpRuntimeService['cleanupRemovedServer']>
  let restartServerSpy: MockInstance<McpRuntimeService['restartServer']>
  let refreshToolsSpy: ReturnType<typeof vi.fn>
  let pathsProvider: ReturnType<PluginRegistryService['registerProtectedDataPathsProvider']>
  let listToolsSpy: MockInstance<McpRuntimeService['listTools']>
  let runtime: McpRuntimeService
  let catalogServiceOverride: McpCatalogService | null
  const hostedServices = new Map<string, unknown>()
  const getToolPolicySnapshot = vi.fn<() => ClaudeAgentToolPolicySnapshot>()
  let deniedAccess: Record<string, string[]>
  let broadcastSpy: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-manager-test-'))
    deniedAccess = {}
    catalogServiceOverride = null
    hostedServices.clear()
    getToolPolicySnapshot.mockReset()
    closeConnectionsSpy = vi.fn().mockResolvedValue(undefined)
    refreshToolsSpy = vi.fn().mockResolvedValue(undefined)
    broadcastSpy = vi.fn()

    vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue([])
    registry = new PluginRegistryService()
    pathsProvider = registry.registerProtectedDataPathsProvider(() => [])
    manager = new PluginManagerService()

    runtime = new McpRuntimeService()
    const close = vi.spyOn(runtime as any, 'closeConnectionsForServer').mockImplementation(closeConnectionsSpy)
    restoreClose = () => close.mockRestore()
    restartServerSpy = vi.spyOn(runtime, 'restartServer').mockResolvedValue(undefined)
    cleanupRemovedServerSpy = vi.spyOn(runtime, 'cleanupRemovedServer')
    listToolsSpy = vi.spyOn(runtime, 'listTools').mockResolvedValue([])
    await runtime._doInit()
    const container = application.getContainer()
    const resolveService = (name: string) => {
      if (hostedServices.has(name)) return hostedServices.get(name)
      if (name === 'WindowManager') {
        const subscribe = () => ({ dispose() {} })
        return {
          getWindow: (id: string) =>
            id === 'closed' ? null : Object.assign(new EventEmitter(), { isDestroyed: () => false }),
          onWindowDestroyed: subscribe,
          onWindowRendererReset: subscribe,
          onWindowReleasedToPool: subscribe
        }
      }
      if (name === 'ClaudeCodeSessionStateService') return { getToolPolicySnapshot }
      if (name === 'AgentSessionRuntimeService')
        return {
          getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          getMcpInteractionHost: () => undefined
        }
      if (name === 'PluginRegistryService') return registry
      if (name === 'PluginManagerService') return manager
      if (name === 'McpRuntimeService') return runtime
      if (name === 'McpCatalogService') {
        return catalogServiceOverride ?? { refreshTools: refreshToolsSpy, clearSharedToolsCache: vi.fn() }
      }
      if (name === 'IpcApiService') {
        return { broadcast: broadcastSpy, broadcastToType: vi.fn() }
      }
      if (name === 'PreferenceService') {
        return {
          get: (key: string) => {
            if (key === 'plugin.official.denied_access') return deniedAccess
            if (key === 'agent.skills.external_export.enabled') return false

            return undefined
          },
          set: (key: string, value: Record<string, string[]>) => {
            if (key === 'plugin.official.denied_access') deniedAccess = value
          }
        }
      }
      return container.get(name)
    }

    vi.spyOn(application, 'get').mockImplementation((name: string) => resolveService(name) as any)
    vi.spyOn(application, 'getOptional').mockImplementation((name: string) => {
      throw new Error(`[ServiceContainer] Service '${name}' is not conditional — use get('${name}').`)
    })
    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.plugins.uninstalls')
        return path.join(tempRoot, 'app.userdata.data', '.plugin-uninstalls', filename ?? '')
      const base =
        key === 'feature.plugins.packages'
          ? path.join(tempRoot, 'packages')
          : key === 'feature.plugins.staging'
            ? path.join(tempRoot, 'staging')
            : key === 'feature.plugins.data'
              ? path.join(tempRoot, 'plugin-data')
              : key === 'feature.plugins.cache'
                ? path.join(tempRoot, 'plugin-cache')
                : key === 'feature.plugins.user_assets'
                  ? path.join(tempRoot, 'user-assets')
                  : key === 'feature.agents.skills'
                    ? path.join(tempRoot, 'skills')
                    : key === 'feature.agents.claude.skills'
                      ? path.join(tempRoot, 'claude-skills')
                      : key === 'external.agents.skills'
                        ? path.join(tempRoot, 'external-skills')
                        : path.join(tempRoot, key)
      return filename ? path.join(base, filename) : base
    })
  })

  afterEach(async () => {
    await runtime._doStop()
    vi.restoreAllMocks()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  async function officialInstall(
    prepare: PrepareOfficialPlugin = async () => ({
      mcpKeys: [],
      publish: vi.fn(),
      dispose: vi.fn(async () => {})
    })
  ) {
    const fixture = await officialFixture()
    manager.configureOfficialPlugins(fixture.client(), prepare)
    await manager.refreshOfficialCatalog()
    const preview = await manager.previewOfficialInstall(fixture.id, '1.0.0', 'first')
    const confirm = () => manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
    return { ...fixture, preview, confirm }
  }

  it('starts with a pinned production catalog, stays offline until asked and rejects a development signer', async () => {
    const fixture = await officialFixture()
    await manager._doInit()
    try {
      await manager.listCatalog()
      expect(fixture.fetch).not.toHaveBeenCalled()
      await expect(manager.listOfficialPlugins()).rejects.toThrow()
      expect(fixture.fetch).toHaveBeenCalledTimes(1)
      expect(pluginInstallationService.getById(fixture.id)).toBeNull()
    } finally {
      await manager._doStop()
      await manager._doDestroy()
    }
  })

  it('reads only the selected release documents on discovery and keeps installed listings readable', async () => {
    const { client, id, assets, releases, publish, fetch } = await officialFixture()
    manager.configureOfficialPlugins(client(), vi.fn())
    const release = releases[1]
    await publish(2, { revocations: [{ pluginId: id, integrity: releases[2].integrity }] })
    const sender = { senderId: 'first' } as const
    const browse = () => pluginHandlers['plugin.official.list']({ language: 'zh' }, sender)
    const registry = 'https://registry.npmjs.org/@cherrystudio%2fofficial-github/1.1.0'
    const path = release.sourceSha + '/plugins/independent/'
    const readme = 'https://raw.githubusercontent.com/CherryHQ/cherry-studio/' + path + 'README.zh.md'
    const changelog = 'https://raw.githubusercontent.com/CherryHQ/cherry-studio/' + path + 'CHANGELOG.zh.md'
    const icon = 'https://raw.githubusercontent.com/CherryHQ/cherry-studio/' + path + 'src/assets/icon.svg'
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="3" /></svg>')
    assets.set(icon, svg)
    const blob = 'https://github.com/CherryHQ/cherry-studio/blob/' + path
    assets.set(
      registry,
      Buffer.from(
        JSON.stringify({
          name: '@cherrystudio/official-github',
          version: release.version,
          dist: { integrity: release.integrity },
          cherrySource: release.sourceSha,
          repository: { directory: 'plugins/independent' }
        })
      )
    )
    assets.set(readme, Buffer.from('# 示例插件\r\n\r\n浏览评审。\r\n\r\n## 如何使用'))
    assets.set(
      changelog,
      Buffer.from(
        '# 示例版本历史\r\n\r\n[English](CHANGELOG.md) | 中文\r\n\r\n## 1.1.0\r\n\r\n- 新增本地预览。\r\n\r\n## 1.0.0\r\n\r\n- 首次发布。\r\n'
      )
    )
    const sourceManifest = 'https://raw.githubusercontent.com/CherryHQ/cherry-studio/' + path + 'plugin.json'
    const metadata = {
      name: id,
      version: release.version,
      displayName: 'Demo',
      author: { name: 'CherryHQ' },
      extensions: { 'com.cherryai.studio': { hostAccess: ['ui.worker', 'agent.list'] } }
    }
    assets.set(sourceManifest, Buffer.from(JSON.stringify(metadata)))
    const listing = {
      manifest: {
        name: id,
        version: release.version,
        display: { displayName: 'Demo', developerName: 'CherryHQ' },
        hostAccess: ['agent.list']
      },
      pluginId: id,
      version: release.version,
      tarballLength: release.tarballLength,
      logoDataUrl: 'data:image/svg+xml;base64,' + svg.toString('base64'),
      changelog: [
        { version: '1.1.0', notes: '- 新增本地预览。' },
        { version: '1.0.0', notes: '- 首次发布。' }
      ],
      introduction: {
        title: '示例插件',
        summary: '浏览评审。',
        readme: blob + 'README.zh.md'
      }
    }
    expect(await browse()).toEqual([listing])
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      catalogUrl,
      registry,
      readme,
      changelog,
      icon,
      sourceManifest
    ])
    expect(pluginInstallationService.getById(id)).toBeNull()
    const preview = await manager.previewOfficialInstall(id, release.version, 'first')
    await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
    fetch.mockClear()
    expect(await browse()).toEqual([{ ...listing, managed: true }])
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      catalogUrl,
      registry,
      readme,
      changelog,
      icon,
      sourceManifest
    ])
    expect(await manager.listOfficialPlugins()).toEqual([])
  })

  it('keeps the signed offer when metadata disagrees or a README is unavailable and never follows registry URLs', async () => {
    const { client, id, releases, assets, fetch } = await officialFixture()
    manager.configureOfficialPlugins(client(), vi.fn())
    const release = releases[2]
    const registry = 'https://registry.npmjs.org/@cherrystudio%2fofficial-github/' + release.version
    const metadata = {
      name: '@cherrystudio/official-github',
      version: release.version,
      dist: { integrity: release.integrity },
      cherrySource: release.sourceSha,
      repository: { directory: 'plugins/sample', url: 'https://example.org' }
    }
    const browse = () => pluginHandlers['plugin.official.list']({ language: 'en' }, { senderId: 'first' })
    const offer = { pluginId: id, version: release.version, tarballLength: release.tarballLength }
    for (const mismatch of [
      { name: '@other/plugin' },
      { version: '9.0.0' },
      { dist: { integrity: releases[0].integrity } },
      { cherrySource: 'a'.repeat(40) },
      { repository: { directory: 'plugins/../root' } }
    ]) {
      assets.set(registry, Buffer.from(JSON.stringify({ ...metadata, ...mismatch })))
      fetch.mockClear()
      expect(await browse()).toEqual([offer])
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([catalogUrl, registry])
    }
    assets.set(registry, Buffer.from(JSON.stringify(metadata)))
    const readme =
      'https://raw.githubusercontent.com/CherryHQ/cherry-studio/' + release.sourceSha + '/plugins/sample/README.md'
    const changelog = readme.replace('README.md', 'CHANGELOG.md')
    const icon = readme.replace('README.md', 'src/assets/icon.svg')
    const sourceManifest = readme.replace('README.md', 'plugin.json')
    for (const identity of [
      { name: 'someone.else', version: release.version },
      { name: id, version: '0.1.0' }
    ]) {
      assets.set(sourceManifest, Buffer.from(JSON.stringify(identity)))
      expect(await browse()).toEqual([offer])
    }
    assets.set(sourceManifest, Buffer.from('{'))
    for (const raw of [undefined, Buffer.from('# Title only'), Buffer.alloc(32769, 65)]) {
      if (raw) assets.set(readme, raw)
      fetch.mockClear()
      expect(await browse()).toEqual([offer])
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        catalogUrl,
        registry,
        readme,
        changelog,
        icon,
        sourceManifest
      ])
    }
    for (const raw of [
      Buffer.from('## 0.9.0\n\n- Wrong version.\n'),
      Buffer.from('## 1.2.0\n\n## 1.1.0\n\n- Empty entry above.\n'),
      Buffer.alloc(64 * 1024 + 1, 65)
    ]) {
      assets.set(changelog, raw)
      expect(await browse()).toEqual([offer])
    }
    assets.delete(changelog)
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" />')
    assets.set(icon, svg)
    expect(await browse()).toEqual([{ ...offer, logoDataUrl: 'data:image/svg+xml;base64,' + svg.toString('base64') }])
    assets.set(readme, Buffer.from('# Sample\n\nA short introduction.'))
    assets.set(icon, Buffer.alloc(32 * 1024 + 1))
    const [entry] = await browse()
    expect(entry.introduction?.title).toBe('Sample')
    expect(entry.logoDataUrl).toBeUndefined()
  })

  it('keeps incompatible releases visible in marketplace browse offers while still blocking downloads', async () => {
    const { id, client, publish, releases, assets } = await officialFixture()
    const incompatibleEngines = { cherry: '>=3.0.0 <4', sdk: '^2.0.0' }
    await publish(2, {
      releases: releases.map((release) => ({ ...release, engines: incompatibleEngines }))
    })
    manager.configureOfficialPlugins(client(), vi.fn())
    const sender = { senderId: 'first' } as const
    const browse = () => pluginHandlers['plugin.official.list']({ language: 'zh' }, sender)

    const latest = releases[2]
    const registry = 'https://registry.npmjs.org/@cherrystudio%2fofficial-github/' + latest.version
    const path = latest.sourceSha + '/plugins/github/'
    assets.set(
      registry,
      Buffer.from(
        JSON.stringify({
          name: '@cherrystudio/official-github',
          version: latest.version,
          dist: { integrity: latest.integrity },
          cherrySource: latest.sourceSha,
          repository: { directory: 'plugins/github' }
        })
      )
    )
    assets.set(
      'https://raw.githubusercontent.com/CherryHQ/cherry-studio/' + path + 'CHANGELOG.zh.md',
      Buffer.from('# 版本历史\n\n## 1.2.0\n\n- 需要新版客户端。\n')
    )

    expect(await manager.listOfficialPlugins()).toEqual([])
    expect(await browse()).toEqual([
      {
        pluginId: id,
        version: latest.version,
        tarballLength: latest.tarballLength,
        incompatible: incompatibleEngines,
        changelog: [{ version: '1.2.0', notes: '- 需要新版客户端。' }]
      }
    ])
    await expect(manager.previewOfficialInstall(id, latest.version, 'first')).rejects.toThrow('Incompatible release')
  })

  it('prefers compatible updates first and surfaces a newer incompatible release once on the latest compatible version', async () => {
    const { id, client, publish, releases, assets } = await officialFixture()
    const incompatibleEngines = { cherry: '>=3.0.0 <4', sdk: '^2.0.0' }
    await publish(2, {
      releases: [releases[0], releases[1], { ...releases[2], engines: incompatibleEngines }]
    })
    const prepare = vi.fn(async () => ({ mcpKeys: [], publish: vi.fn(), dispose: vi.fn(async () => {}) }))
    manager.configureOfficialPlugins(client(), prepare)
    const sender = { senderId: 'first' } as const
    const browse = () => pluginHandlers['plugin.official.list']({ language: 'zh' }, sender)

    const latest = releases[2]
    const registry = 'https://registry.npmjs.org/@cherrystudio%2fofficial-github/' + latest.version
    const path = latest.sourceSha + '/plugins/github/'
    assets.set(
      registry,
      Buffer.from(
        JSON.stringify({
          name: '@cherrystudio/official-github',
          version: latest.version,
          dist: { integrity: latest.integrity },
          cherrySource: latest.sourceSha,
          repository: { directory: 'plugins/github' }
        })
      )
    )
    assets.set(
      'https://raw.githubusercontent.com/CherryHQ/cherry-studio/' + path + 'CHANGELOG.zh.md',
      Buffer.from('# 版本历史\n\n## 1.2.0\n\n- 需要新版客户端。\n')
    )

    await manager.refreshOfficialCatalog()
    const installed = await manager.previewOfficialInstall(id, releases[0].version, 'first')
    await manager.confirmOfficialInstall(installed.previewId, 'first', installed.capabilityDigest)
    const [compatibleOffer] = await browse()
    expect(compatibleOffer).toMatchObject({
      pluginId: id,
      version: releases[1].version,
      base: { version: releases[0].version, digest: installed.digest }
    })
    expect(compatibleOffer.incompatible).toBeUndefined()

    const upgrade = await manager.previewOfficialInstall(id, releases[1].version, 'first', {
      base: { version: releases[0].version, digest: installed.digest }
    })
    await manager.confirmOfficialInstall(upgrade.previewId, 'first', upgrade.capabilityDigest, true)
    await manager.setEnabled(id, true)
    const [incompatibleUpdate] = await browse()
    expect(incompatibleUpdate).toMatchObject({
      pluginId: id,
      version: latest.version,
      base: { version: releases[1].version, digest: upgrade.digest },
      managed: true,
      incompatible: incompatibleEngines,
      changelog: [{ version: '1.2.0', notes: '- 需要新版客户端。' }]
    })
    expect(await manager.listOfficialPlugins()).toEqual([])
  })

  it('offers only eligible metadata and requires separate window-bound download, install and enable actions', async () => {
    const { id, client, fetch, releases, publish } = await officialFixture({ server: 'throw new Error("not enabled")' })
    const prepare = vi.fn(async () => ({ mcpKeys: [], publish() {}, async dispose() {} }))
    manager.configureOfficialPlugins(client(), prepare)
    const sender = { senderId: 'first' } as never
    const other = { senderId: 'second' } as never
    const list = () => pluginHandlers['plugin.official.list'](undefined, sender)
    await expect(pluginHandlers['plugin.official.list'](undefined, { senderId: 'closed' })).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
    await publish(2, { revocations: [{ pluginId: id, integrity: releases[2].integrity }] })
    const target = { pluginId: id, version: '1.1.0' }
    expect(await list()).toEqual([{ ...target, tarballLength: releases[1].tarballLength }])
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([catalogUrl])
    const download = () => pluginHandlers['plugin.official.preview'](target, sender)
    const preview = await download()
    expect(preview).toMatchObject({ ...target, displayName: 'GitHub', hostAccess: ['agent.context.provide'] })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(pluginInstallationService.getById(id)).toBeNull()
    const { previewId, capabilityDigest } = preview
    const consent = { previewId, capabilityDigest }
    await expect(pluginHandlers['plugin.official.confirm'](consent, other)).rejects.toThrow()
    await pluginHandlers['plugin.official.cancel']({ previewId }, sender)
    await expect(pluginHandlers['plugin.official.confirm'](consent, sender)).rejects.toThrow()
    const next = await download()
    await pluginHandlers['plugin.official.confirm'](
      { previewId: next.previewId, capabilityDigest: next.capabilityDigest },
      sender
    )
    expect(pluginInstallationService.getById(id)).toMatchObject({
      version: target.version,
      installState: 'installed-disabled'
    })
    expect(await list()).toEqual([])
    expect(prepare).not.toHaveBeenCalled()
    await manager.setEnabled(id, true)
    expect(prepare).toHaveBeenCalledOnce()
  })

  it('offers only the newest compatible update and binds the consent to a still-installed base and unchanged grants', async () => {
    const { id, client, fetch, publish, releases } = await officialFixture({
      server: 'throw new Error("preview cannot execute code")',
      worker: (version) => (version === '1.0.0' ? 'void 0' : undefined),
      access: (version) => (version === '1.0.0' ? ['agent.context.provide'] : ['agent.sessions.create'])
    })
    releases[2] = { ...releases[2], engines: { ...releases[2].engines, sdk: '^2.0.0' } }
    await publish(2)
    const prepare = vi.fn(async () => ({ mcpKeys: [], publish: vi.fn(), dispose: vi.fn(async () => {}) }))
    manager.configureOfficialPlugins(client(), prepare)
    await manager.refreshOfficialCatalog()
    const first = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    await manager.confirmOfficialInstall(first.previewId, 'first', first.capabilityDigest)
    const sender = { senderId: 'first' } as const
    const other = { senderId: 'second' } as const
    const list = () => pluginHandlers['plugin.official.list'](undefined, sender)
    const target = { pluginId: id, version: '1.1.0' }
    const base = { version: '1.0.0', digest: first.digest }
    fetch.mockClear()
    expect(await list()).toEqual([{ ...target, base, tarballLength: releases[1].tarballLength }])
    await expect(pluginHandlers['plugin.official.preview'](target, sender)).rejects.toThrow()
    await expect(
      pluginHandlers['plugin.official.preview_update'](
        { ...target, base: { ...base, digest: 'a'.repeat(128) } },
        sender
      )
    ).rejects.toThrow()
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([catalogUrl])
    const preview = (window = sender as { senderId: string }) =>
      pluginHandlers['plugin.official.preview_update']({ ...target, base }, window)
    const confirm = (
      { previewId, capabilityDigest }: { previewId: string; capabilityDigest: string },
      accept = true,
      window = sender as { senderId: string }
    ) =>
      pluginHandlers['plugin.official.confirm_update'](
        { previewId, capabilityDigest, acceptAdditionalAccess: accept },
        window
      )
    const cancelled = await preview()
    expect(cancelled.update).toEqual({
      base,
      added: ['agent.sessions.create'],
      removed: ['agent.context.provide'],
      timing: 'disabled'
    })
    await expect(
      pluginHandlers['plugin.official.confirm'](
        { previewId: cancelled.previewId, capabilityDigest: cancelled.capabilityDigest },
        sender
      )
    ).rejects.toThrow()
    await expect(confirm(cancelled, true, other)).rejects.toThrow()
    await pluginHandlers['plugin.official.cancel']({ previewId: cancelled.previewId }, sender)
    await expect(confirm(cancelled)).rejects.toThrow()
    const declined = await preview()
    await expect(confirm(declined, false)).rejects.toThrow()
    await expect(confirm(declined)).rejects.toThrow()
    expect(await manager.pendingOfficialVersion(id)).toBeNull()
    const stale = await preview()
    deniedAccess[id] = ['agent.context.provide']
    await expect(confirm(stale)).rejects.toThrow('access')
    expect(pluginInstallationService.getById(id)?.digest).toBe(first.digest)
    deniedAccess[id] = []
    const [one, two] = await Promise.all([preview(), preview(other)])
    const results = await Promise.allSettled([confirm(one), confirm(two, true, other)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(await manager.pendingOfficialVersion(id)).toBe('1.1.0')
    expect(await list()).toEqual([])
    expect(prepare).not.toHaveBeenCalled()
    await manager.uninstall(id)
    expect(await manager.pendingOfficialVersion(id)).toBeNull()
  })

  it('invalidates outstanding update consent on uninstall even if the same release is reinstalled', async () => {
    const { id, preview, confirm } = await officialInstall()
    await confirm()
    const base = { version: preview.version, digest: preview.digest }
    const old = await manager.previewOfficialInstall(id, '1.1.0', 'first', { base })
    await manager.uninstall(id)
    const fresh = await manager.previewOfficialInstall(id, base.version, 'first')
    await manager.confirmOfficialInstall(fresh.previewId, 'first', fresh.capabilityDigest)
    await expect(manager.confirmOfficialInstall(old.previewId, 'first', old.capabilityDigest, true)).rejects.toThrow()
    expect(await manager.pendingOfficialVersion(id)).toBeNull()
  })

  it('enforces revocations on delayed enable after catalog refresh without downloading the package again', async () => {
    const prepare = vi.fn(async () => ({ mcpKeys: [], publish() {}, async dispose() {} }))
    const { id, confirm, fetch, releases, publish } = await officialInstall(prepare)
    await confirm()
    fetch.mockClear()
    await expect(manager.setEnabled(id, true)).resolves.toMatchObject({ runtimeState: 'active' })
    expect(fetch).not.toHaveBeenCalled()
    await manager.setEnabled(id, false)

    await publish(2, { revocations: [{ pluginId: id, integrity: releases[0].integrity }] })
    await manager.refreshOfficialCatalog()
    await expect(manager.setEnabled(id, true)).rejects.toThrow('unavailable')
    expect(prepare).toHaveBeenCalledOnce()
    expect(pluginInstallationService.getById(id)?.installState).toBe('installed-disabled')
  })

  it.each([true, false])(
    'checks the protected hook against the manifest (declared: %s) and current grants on every call',
    async (declared) => {
      const { id, client } = await officialFixture({
        access: () => (declared ? [agentContextProviderHook.id] : []),
        server: `
        import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
        import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
        export default defineServerPlugin({id:'cherry.github',version:'1.0.0',
          setup(ctx) {
            ctx.hooks.tap(agentContextProviderHook, async ({workspacePath})=>({id:'rep',content:workspacePath}))
          }
        })
      `
      })
      manager.configureOfficialPlugins(client(), prepareOfficialServer)
      await manager.refreshOfficialCatalog()
      const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
      await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
      const collect = () => registry.collect(agentContextProviderHook, { workspacePath: tempRoot })
      if (!declared) {
        await expect(manager.setEnabled(id, true)).rejects.toThrow('declare')
        expect(await collect()).toEqual([])
        return
      }
      deniedAccess[id] = [agentContextProviderHook.id]
      await manager.setEnabled(id, true)
      expect(await collect()).toEqual([])
      deniedAccess[id] = []
      expect(await collect()).toEqual([{ id: 'rep', content: tempRoot }])
      deniedAccess[id] = [agentContextProviderHook.id]
      expect(await collect()).toEqual([])
      await manager.setEnabled(id, false)
    }
  )

  it('binds hosted MCP only on verified activation and keeps choices until uninstall', async () => {
    const { id, client } = await officialFixture({
      access: () => [],
      server: `
        import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
        export default defineServerPlugin({ id:'cherry.github', version:'1.0.0', setup(ctx) {
          ctx.registerMcpServer('review', () => { throw new Error('factory must be lazy') })
        } })
      `
    })
    manager.configureOfficialPlugins(client(), prepareOfficialServer)
    await manager.refreshOfficialCatalog()
    const install = async () => {
      const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
      await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
      expect(mcpServerService.listBySourcePluginId(id)).toEqual([])
      await manager.setEnabled(id, true)
      const servers = mcpServerService.listBySourcePluginId(id)
      expect(servers).toHaveLength(1)
      return servers[0]
    }
    const server = await install()
    expect(server).toMatchObject({ type: 'inMemory', isActive: true, sourcePluginId: id, installSource: 'plugin' })
    expect((await manager.getCatalogItem(id))?.mcpServers).toMatchObject([
      { key: 'review', installedServerId: server.id }
    ])
    expect(refreshToolsSpy).not.toHaveBeenCalled()
    expect(mcpServerService.findByIdOrName(server.name)).toBeUndefined()
    expect(() => mcpServerService.update(server.id, { type: 'stdio', command: 'wrong' })).toThrow()
    const first = registry.getHostedMcpServer(id, server.id)
    expect(first).toBeDefined()
    expect(registry.getHostedMcpServer('cherry.other', server.id)).toBeUndefined()
    expect(await dbh.db.select().from(agentMcpServerTable)).toEqual([])
    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'claude-code', name: 'Bound Agent', instructions: '', model: null, orderKey: 'a0' })
    await dbh.db.insert(agentMcpServerTable).values({ agentId, mcpServerId: server.id })
    mcpServerService.update(server.id, { isActive: false })
    await manager.setEnabled(id, false)
    expect(registry.getHostedMcpServer(id, server.id)).toBeUndefined()
    expect(first?.signal.aborted).toBe(true)
    await manager.setEnabled(id, true)
    expect(mcpServerService.getById(server.id).isActive).toBe(false)
    expect(await dbh.db.select().from(agentMcpServerTable)).toMatchObject([{ agentId, mcpServerId: server.id }])
    expect(registry.getHostedMcpServer(id, server.id)).not.toBe(first)
    await manager.uninstall(id)
    expect(await dbh.db.select().from(agentMcpServerTable)).toEqual([])
    expect((await install()).id).not.toBe(server.id)
    await manager.uninstall(id)
  })

  it('publishes nothing if setup catches a missing page entry after registering a server', async () => {
    const { id, client } = await officialFixture({
      server: `
        import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
        export default defineServerPlugin({ id:'cherry.github', version:'1.0.0', setup(ctx) {
          ctx.registerMcpServer('review', () => ({}))
          try {
            ctx.registerSurfaces({
              declaration: { launchpad: [{id:'list',titleKey:'List',route:'inbox'}] },
              identity: async () => 'me',
              read: async () => ({actions:[]})
            })
          } catch {}
        } })
      `
    })
    manager.configureOfficialPlugins(client(), prepareOfficialServer)
    await manager.refreshOfficialCatalog()
    const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
    await expect(manager.setEnabled(id, true)).rejects.toThrow(/Missing packaged page/)
    expect(mcpServerService.listBySourcePluginId(id)).toEqual([])
    expect(pluginInstallationService.getById(id)?.installState).toBe('installed-disabled')
  })

  it.each(['review', ' ', '../review'])(
    'rejects a caught duplicate or invalid server key %j before publishing the page',
    async (key) => {
      const { id, client } = await officialFixture({
        page: '<main />',
        server: `
        import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
        export default defineServerPlugin({ id:'cherry.github', version:'1.0.0', setup(ctx) {
          ctx.registerSurfaces({declaration:{launchpad:[{id:'list',titleKey:'List',route:'detail'}]},identity:async()=>'me', read:async()=>({actions:[]})})
          ctx.registerMcpServer('review', () => ({}))
          try { ctx.registerMcpServer(${JSON.stringify(key)}, () => ({})) } catch {}
        } })
      `
      })
      manager.configureOfficialPlugins(client(), prepareOfficialServer)
      await manager.refreshOfficialCatalog()
      const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
      await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
      await expect(manager.setEnabled(id, true)).rejects.toThrow(/MCP registration/)
      expect(mcpServerService.listBySourcePluginId(id)).toEqual([])
      expect(registry.getSurfaces(id, 1)).toBeUndefined()
      expect(pluginInstallationService.getById(id)?.installState).toBe('installed-disabled')
    }
  )

  it('publishes signed Workers with their enabled package, independently of legacy settings', async () => {
    const worker = 'throw new Error("Main must never run the Worker")'
    const { client, id, releases, publish } = await officialFixture({
      worker,
      server: `
        import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
        export default defineServerPlugin({ id:'cherry.github', version:'1.0.0', setup(ctx) {
          ctx.registerSurfaces({
            declaration: { summary: {id:'list',labelKey:'List'} },
            identity: async () => 'account',
            read: async () => ({summary:{elements:[{type:'Text',id:'title',props:{text:'Fallback'}}]},
                                viewProps:{summary:{items:[42]}}, actions:[]})
          })
        } })
      `
    })
    manager.configureOfficialPlugins(client(), prepareOfficialServer)
    await manager.refreshOfficialCatalog()
    const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    expect(preview.hostAccess).toEqual(['agent.context.provide'])
    await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
    expect(await manager.readUiManifest(id)).toBeNull()
    const catalog = await manager.getCatalogItem(id)
    expect(catalog).toMatchObject({
      installState: 'installed-disabled',
      display: {
        displayName: 'GitHub',
        shortDescription: expect.stringContaining('GitHub'),
        logoDataUrl: expect.stringMatching(/^data:image\/svg\+xml;base64,/)
      }
    })
    deniedAccess[id] = ['ui.worker', 'agent.context.provide']
    expect((await manager.getCatalogItem(id))?.official).toMatchObject({
      hostAccess: ['agent.context.provide'],
      denied: ['agent.context.provide']
    })
    const { generation } = await manager.setEnabled(id, true)
    const active = {
      kind: 'surfaces',
      generation,
      artwork: { 'icon.svg': catalog?.display?.logoDataUrl },
      declaration: { summary: { id: 'list' } },
      workers: { protocol: 1, digest: preview.digest, summary: { id: 'list', source: worker } }
    }
    expect(await manager.readUiManifest(id)).toMatchObject(active)
    const reading = await registry
      .getSurfaces(id, generation)!
      .read(
        { windowId: 'first', instance: 'view' },
        { sessionId: 's', workspaceId: null, workspacePath: null, environmentId: null, locale: 'en-us' },
        new AbortController().signal
      )
    expect(reading.summary?.elements[0].props).toMatchObject({ text: 'Fallback' })
    expect(reading.viewProps?.summary).toEqual({ items: [42] })
    const setAccess = (key: string, allowed: boolean) =>
      pluginHandlers['plugin.official.set_access'](
        { pluginId: id, version: preview.version, digest: preview.digest, key, allowed },
        { senderId: 'first' }
      )
    await expect(setAccess('workspace.register', true)).rejects.toThrow('declared')
    await expect(setAccess('ui.worker', false)).rejects.toThrow('declared')
    await expect(setAccess('ui.worker', true)).rejects.toThrow('declared')
    await setAccess('agent.context.provide', true)
    expect((await manager.getCatalogItem(id))?.official?.denied).toEqual([])
    await manager.refreshOfficialCatalog()
    expect(await manager.readUiManifest(id)).toMatchObject(active)
    await manager.setEnabled(id, false)
    expect(await manager.readUiManifest(id)).toBeNull()
    expect(registry.getSurfaces(id, generation)).toBeUndefined()
    await manager.setEnabled(id, true)
    expect(await manager.readUiManifest(id)).toMatchObject({ workers: active.workers })
    await publish(2, { revocations: [{ pluginId: id, integrity: releases[0].integrity }] })
    await manager.refreshOfficialCatalog()
    expect(await manager.readUiManifest(id)).toBeNull()
  })

  it('adds a Worker without requesting additional host access on update', async () => {
    const { client, id } = await officialFixture({
      server: 'throw new Error("disabled update must not execute")',
      worker: (version) => (version === '1.0.0' ? undefined : 'void 0')
    })
    manager.configureOfficialPlugins(client(), prepareOfficialServer)
    await manager.refreshOfficialCatalog()
    const first = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    await manager.confirmOfficialInstall(first.previewId, 'first', first.capabilityDigest)
    const base = { version: first.version, digest: first.digest }
    const update = await manager.previewOfficialInstall(id, '1.2.0', 'first', { base })
    expect(update.update).toEqual({ base, added: [], removed: [], timing: 'disabled' })
    await manager.confirmOfficialInstall(update.previewId, 'first', update.capabilityDigest, false)
    expect(await manager.pendingOfficialVersion(id)).toBe('1.2.0')
    expect(await manager.readUiManifest(id)).toBeNull()
  })

  it('loads the signed server only after enable and publishes the same generation on every retry', async () => {
    const fixture = await officialFixture({
      server: `
      import { defineServerPlugin, defineProvider } from '@cherrystudio/plugin-sdk/server'
      export default defineServerPlugin({ id:'cherry.github', version:'1.0.0', setup(ctx){
        ctx.registerProvider(defineProvider('fixture.paths'), {id:'repo', root:ctx.paths.userAssets})
      } })
    `
    })
    const { id } = fixture
    manager.configureOfficialPlugins(fixture.client(), prepareOfficialServer)
    await manager.refreshOfficialCatalog()
    const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
    const provider = () => registry.getProvider(defineProvider('fixture.paths'), 'repo', id)
    expect(provider()).toBeUndefined()
    const data = application.getPath('feature.plugins.data', id)
    const workspace = path.join(data, 'workspaces', 'active')
    registry.registerProtectedDataPathsProvider((pluginId) => (pluginId === id ? [workspace] : []))
    writeFile(workspace, 'work.txt', 'keep')
    for (const generation of [1, 2]) {
      expect(await manager.setEnabled(id, true)).toMatchObject({ runtimeState: 'active', generation })
      expect(registry.getRuntime(id)).toEqual({ runtimeState: 'active', generation })
      expect(provider()).toEqual({ id: 'repo', root: application.getPath('feature.plugins.user_assets.repos') })
      if (generation === 2) {
        writeFile(data, 'workspaces/disposable.txt', 'discard')
        await manager.clearData(id)
        expect(fs.readFileSync(path.join(workspace, 'work.txt'), 'utf8')).toBe('keep')
        expect(fs.existsSync(path.join(data, 'workspaces/disposable.txt'))).toBe(false)
        expect(registry.getRuntime(id)).toEqual({ runtimeState: 'active', generation: 3 })
        vi.spyOn(registry, 'purgePluginDataDirectory').mockRejectedValueOnce(new Error('busy'))
        await expect(manager.clearData(id)).rejects.toThrow('busy')
        expect(provider()).toMatchObject({ id: 'repo' })
        expect(registry.getRuntime(id)).toEqual({ runtimeState: 'active', generation: 4 })
      }
      await manager.setEnabled(id, false)
      expect(provider()).toBeUndefined()
    }
    await manager.clearData(id)
    expect(fs.readFileSync(path.join(workspace, 'work.txt'), 'utf8')).toBe('keep')
  })

  it.each([
    {
      reason: 'a different plugin ID',
      server: `import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
        export default defineServerPlugin({id:'cherry.other', version:'1.0.0'})`
    },
    {
      reason: 'a copy without host SDK identity',
      server: `import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
        const plugin = defineServerPlugin({id:'cherry.github', version:'1.0.0'})
        export default { ...plugin }`
    }
  ])('rejects a signed entry with $reason before registration', async ({ server }) => {
    const fixture = await officialFixture({ server })
    const { id } = fixture
    manager.configureOfficialPlugins(fixture.client(), prepareOfficialServer)
    await manager.refreshOfficialCatalog()
    const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
    await expect(manager.setEnabled(id, true)).rejects.toThrow('Unexpected server identity')
    expect(registry.getRuntime('cherry.other').runtimeState).toBe('dormant')
    expect(pluginInstallationService.getById(id)?.installState).toBe('installed-disabled')
  })

  it('binds official consent to one sender, access digest and commit, preserving repositories on uninstall', async () => {
    const { id, preview, confirm, assets: downloads, releases } = await officialInstall()
    expect(preview.hostAccess).toContain('agent.context.provide')
    await expect(manager.confirmOfficialInstall(preview.previewId, 'other', preview.capabilityDigest)).rejects.toThrow(
      'consent'
    )
    await expect(manager.confirmOfficialInstall(preview.previewId, 'first', 'wrong')).rejects.toThrow('consent')
    expect(pluginInstallationService.getById(id)).toBeNull()
    const results = await Promise.allSettled([confirm(), confirm()])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(pluginInstallationService.getById(id)).toMatchObject({
      digest: preview.digest,
      source: 'official',
      installState: 'installed-disabled'
    })
    expect(await manager.setEnabled(id, true)).toMatchObject({ installState: 'installed-enabled' })
    expect(await manager.readUiManifest(id)).toBeNull()
    expect((await manager.getCatalogItem(id))?.diagnostics).toEqual([])
    await manager.setEnabled(id, false)
    const root = application.getPath('feature.plugins.packages', id)
    expect(fs.readdirSync(root)).toEqual([`${preview.digest}.tgz`])
    expect(fs.readFileSync(path.join(root, `${preview.digest}.tgz`))).toEqual(downloads.get(releases[0].assetUrl))
    fs.appendFileSync(path.join(root, `${preview.digest}.tgz`), 'tampered')
    await expect(manager.setEnabled(id, true)).rejects.toThrow('length')
    expect(pluginInstallationService.getById(id)?.installState).toBe('installed-disabled')
    const assets = application.getPath('feature.plugins.user_assets', id)
    writeFile(assets, 'repo/README', 'user work')
    await manager.uninstall(id)
    expect(pluginInstallationService.getById(id)).toBeNull()
    expect(fs.existsSync(root)).toBe(false)
    expect(fs.readFileSync(path.join(assets, 'repo/README'), 'utf8')).toBe('user work')
  })

  it('keeps the installation until abandoned server setup cleanup succeeds', async () => {
    const fixture = await officialFixture()
    const { id } = fixture
    const release = vi.fn(async (): Promise<void> => {
      throw new Error('busy')
    })
    const mod = defineServerPlugin({
      id,
      setup(ctx) {
        ctx.onDispose(release)
        throw new Error('setup failed')
      }
    })
    manager.configureOfficialPlugins(fixture.client(), (_, signal, generation) =>
      registry.preparePlugin(mod, generation, signal)
    )
    await manager.refreshOfficialCatalog()
    const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
    await expect(manager.setEnabled(id, true)).rejects.toThrow('Plugin cleanup failed')
    await expect(manager.setEnabled(id, false)).rejects.toThrow('Plugin cleanup failed')
    await expect(manager.clearData(id)).rejects.toThrow('Plugin cleanup failed')
    await expect(manager.uninstall(id)).rejects.toThrow('Plugin cleanup failed')
    expect(pluginInstallationService.getById(id)?.installState).toBe('installed-disabled')
    release.mockImplementation(async () => {})
    await manager.uninstall(id)
    expect(pluginInstallationService.getById(id)).toBeNull()
    await registry.registerPlugin(defineServerPlugin({ id }))
  })

  it.each(['uninstall', 'clearData'] as const)('blocks %s until workspace paths are available', async (operation) => {
    const { id, confirm } = await officialInstall()
    await confirm()
    await manager.setEnabled(id, true)
    const data = application.getPath('feature.plugins.data', id)
    const workspace = path.join(data, 'workspaces', 'active')
    writeFile(workspace, 'notes.txt', 'mine')
    writeFile(data, 'private.txt', 'discard')
    pathsProvider.dispose()

    await expect(manager[operation](id)).rejects.toThrow('Protected plugin paths unavailable')
    expect(manager.listPlugins()).toContainEqual(
      expect.objectContaining({ id, runtimeState: 'active', installState: 'installed-enabled' })
    )
    expect(fs.existsSync(path.join(data, 'private.txt'))).toBe(true)
    registry.registerProtectedDataPathsProvider((pluginId) => (pluginId === id ? [workspace] : []))
    await manager[operation](id)
    expect(fs.existsSync(path.join(data, 'private.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8')).toBe('mine')
  })

  it.each([false, true])('defers committed prunes until after boot (stop early: %s)', async (stopEarly) => {
    pathsProvider.dispose()
    const id = 'cherry.github'
    const pending = application.getPath('feature.plugins.uninstalls', id)
    const data = application.getPath('feature.plugins.data', id)
    const workspace = path.join(data, 'workspaces', 'retained')
    writeFile(pending, 'prune-data', '')
    writeFile(workspace, 'notes.txt', 'mine')
    writeFile(data, 'private.txt', 'discard')

    await manager._doInit()
    try {
      expect(fs.existsSync(pending)).toBe(true)
      expect(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8')).toBe('mine')
      registry.registerProtectedDataPathsProvider((pluginId) => (pluginId === id ? [workspace] : []))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await manager._doAllReady()
      expect(fs.existsSync(pending)).toBe(true)
      if (stopEarly) await manager._doStop()
      await vi.runOnlyPendingTimersAsync()
      vi.useRealTimers()
      if (stopEarly) {
        expect(fs.existsSync(pending)).toBe(true)
        expect(fs.existsSync(path.join(data, 'private.txt'))).toBe(true)
        return
      }
      await vi.waitFor(() => expect(fs.existsSync(pending)).toBe(false))
      expect(fs.existsSync(path.join(data, 'private.txt'))).toBe(false)
      expect(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8')).toBe('mine')
    } finally {
      vi.useRealTimers()
      if (manager.isReady) await manager._doStop()
    }
  })

  it('allows reinstall after a released workspace no longer exists on disk', async () => {
    const { id, confirm } = await officialInstall()
    await confirm()
    const data = application.getPath('feature.plugins.data', id)
    writeFile(data, 'workspaces/released/notes.txt', 'released')
    const workspace = fs.realpathSync(path.join(data, 'workspaces', 'released'))
    fs.rmSync(workspace, { recursive: true })
    registry.registerProtectedDataPathsProvider((pluginId) => (pluginId === id ? [workspace] : []))
    writeFile(data, 'workspaces/disposable.txt', 'discard')
    await manager.uninstall(id)
    expect(fs.existsSync(data)).toBe(false)
    const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
    expect(pluginInstallationService.getById(id)?.installState).toBe('installed-disabled')
  })

  it.each([true, false])('allows only retained workspace paths on reinstall (leaf present: %s)', async (present) => {
    const { id, confirm } = await officialInstall()
    await confirm()
    const data = application.getPath('feature.plugins.data', id)
    writeFile(data, 'workspaces/retained/notes.txt', 'mine')
    const workspace = fs.realpathSync(path.join(data, 'workspaces', 'retained'))
    registry.registerProtectedDataPathsProvider((pluginId) => (pluginId === id ? [workspace] : []))
    await manager.uninstall(id)
    if (!present) fs.rmSync(workspace, { recursive: true })

    const reinstall = async () => {
      const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
      await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
    }
    writeFile(data, 'workspaces/unknown.txt', 'other')
    await expect(reinstall()).rejects.toThrow('occupied')
    const unknown = path.join(data, 'workspaces', 'unknown.txt')
    expect(fs.readFileSync(unknown, 'utf8')).toBe('other')
    fs.unlinkSync(unknown)
    if (!present) {
      const outside = path.join(tempRoot, 'outside')
      writeFile(outside, 'notes.txt', 'other')
      fs.symlinkSync(outside, workspace, 'junction')
      await expect(reinstall()).rejects.toThrow('occupied')
      fs.unlinkSync(workspace)
      expect(fs.readFileSync(path.join(outside, 'notes.txt'), 'utf8')).toBe('other')
    }
    await reinstall()
    expect(pluginInstallationService.getById(id)?.installState).toBe('installed-disabled')
    if (present) expect(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8')).toBe('mine')
    else expect(fs.existsSync(workspace)).toBe(false)
  })

  it('keeps protected workspace files through uninstall rollback and cleanup retry', async () => {
    const { id, confirm } = await officialInstall()
    await confirm()
    const data = application.getPath('feature.plugins.data', id)
    const workspace = path.join(data, 'workspaces', 'retained')
    registry.registerProtectedDataPathsProvider((pluginId) => (pluginId === id ? [workspace] : []))
    writeFile(workspace, 'notes.txt', 'mine')
    writeFile(data, 'workspaces/disposable.txt', 'discard')
    vi.spyOn(pluginInstallationService, 'deleteByIdTx').mockImplementationOnce(() => {
      throw new Error('rollback')
    })
    await expect(manager.uninstall(id)).rejects.toThrow('rollback')
    expect(fs.readFileSync(path.join(data, 'workspaces/disposable.txt'), 'utf8')).toBe('discard')
    expect(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8')).toBe('mine')
    const prune = vi.spyOn(registry, 'purgePluginDataDirectory').mockImplementationOnce(() => {
      throw new Error('busy')
    })
    await expect(manager.uninstall(id)).rejects.toMatchObject({ code: 'PLUGIN_CLEANUP_PENDING' })
    expect(pluginInstallationService.getById(id)).toBeNull()
    expect(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8')).toBe('mine')
    prune.mockRestore()
    const missing = vi.spyOn(registry, 'getProtectedDataPaths').mockReturnValue([])
    await expect(manager.uninstall(id, { cleanupOnly: true })).rejects.toMatchObject({ code: 'PLUGIN_CLEANUP_PENDING' })
    expect(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8')).toBe('mine')
    missing.mockRestore()
    await manager.uninstall(id, { cleanupOnly: true })
    expect(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8')).toBe('mine')
    expect(fs.existsSync(path.join(data, 'workspaces/disposable.txt'))).toBe(false)
  })

  it('rejects canceled, expired and subsequently revoked previews before creating an installation', async () => {
    const { preview, confirm, id, publish, releases } = await officialInstall()
    manager.cancelOfficialInstall(preview.previewId, 'first')
    await expect(confirm()).rejects.toThrow('consent')
    const expiring = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000)
    await expect(
      manager.confirmOfficialInstall(expiring.previewId, 'first', expiring.capabilityDigest)
    ).rejects.toThrow('Expired')
    clock.mockRestore()
    const revoked = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    await publish(2, { revocations: [{ pluginId: id, integrity: releases[0].integrity }] })
    await manager.refreshOfficialCatalog()
    await expect(manager.confirmOfficialInstall(revoked.previewId, 'first', revoked.capabilityDigest)).rejects.toThrow(
      'unavailable'
    )
    expect(pluginInstallationService.getById(id)).toBeNull()
    expect(fs.existsSync(path.join(application.getPath('feature.plugins.packages', id), `${revoked.digest}.tgz`))).toBe(
      false
    )
  })

  it('rejects an ID claimed after preview even without an installation or components', async () => {
    const { id, confirm } = await officialInstall()
    await dbh.db.insert(pluginTable).values({ id, source: 'local', enabled: true })

    await expect(confirm()).rejects.toThrow('occupied')
    expect(pluginInstallationService.getById(id)).toBeNull()
    expect(dbh.db.select().from(pluginTable).all()).toContainEqual(
      expect.objectContaining({ id, source: 'local', enabled: true })
    )
  })

  it('leaves a portable package without an installation row untouched on official confirmation', async () => {
    const { id, confirm, preview } = await officialInstall()
    const root = application.getPath('feature.plugins.packages', id)
    createSamplePackage(root, { name: id })
    const manifest = fs.readFileSync(path.join(root, 'plugin.json'))

    await expect(confirm()).rejects.toThrow('occupied')
    expect(pluginInstallationService.getById(id)).toBeNull()
    expect(fs.readFileSync(path.join(root, 'plugin.json'))).toEqual(manifest)
    expect(fs.existsSync(path.join(root, `${preview.digest}.tgz`))).toBe(false)
  })

  it('recovers an archive written before the installation row committed', async () => {
    const { id, confirm, preview, assets, releases } = await officialInstall()
    const root = application.getPath('feature.plugins.packages', id)
    fs.mkdirSync(root, { recursive: true })
    const file = path.join(root, `${preview.digest}.tgz`)
    fs.writeFileSync(file, assets.get(releases[0].assetUrl)!)
    await confirm()
    expect(pluginInstallationService.getById(id)).toMatchObject({ digest: preview.digest, source: 'official' })
  })

  it('rejects and preserves conflicting bytes at the expected archive path', async () => {
    const { id, confirm, preview } = await officialInstall()
    const root = application.getPath('feature.plugins.packages', id)
    const name = `${preview.digest}.tgz`
    writeFile(root, name, 'unrelated')
    await expect(confirm()).rejects.toThrow('length')
    expect(pluginInstallationService.getById(id)).toBeNull()
    expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe('unrelated')
  })

  it('restarts official downloads with the original trust configuration and invalidates old consent', async () => {
    const { id, confirm, releases } = await officialInstall()
    await manager._doInit()
    await manager._doStop()
    await manager._doInit()
    try {
      await expect(confirm()).rejects.toThrow('consent')
      await expect(manager.refreshOfficialCatalog()).resolves.toEqual(releases)
      const preview = await manager.previewOfficialInstall(id, '1.0.0', 'first')
      await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
      expect(pluginInstallationService.getById(id)?.installState).toBe('installed-disabled')
    } finally {
      await manager._doStop()
      await manager._doDestroy()
    }
  })

  it('can retry after an interrupted atomic write without loading partial bytes', async () => {
    const { id, confirm, preview, assets, releases } = await officialInstall()
    const root = application.getPath('feature.plugins.packages', id)
    const name = `${preview.digest}.tgz`
    writeFile(root, `${name}.tmp-3b2c54a9-168c-428b-9230-5e416af07dc2`, 'partial')
    await confirm()
    expect(fs.readFileSync(path.join(root, name))).toEqual(assets.get(releases[0].assetUrl))
    expect(pluginInstallationService.getById(id)?.digest).toBe(preview.digest)
  })

  it('preserves an orphaned update descriptor without inheriting its approval', async () => {
    const { id, confirm, preview } = await officialInstall()
    const root = application.getPath('feature.plugins.packages', id)
    const pending = JSON.stringify({
      base: preview.digest,
      candidate: 'b'.repeat(64),
      version: '1.1.0',
      grant: preview.capabilityDigest,
      phase: 'approved'
    })
    writeFile(root, 'pending.json', pending)
    await expect(confirm()).rejects.toThrow('occupied')
    expect(pluginInstallationService.getById(id)).toBeNull()
    expect(fs.readFileSync(path.join(root, 'pending.json'), 'utf8')).toEqual(pending)
  })

  it('refuses to claim an identity if its private directory cannot be inspected', async () => {
    const { id, confirm } = await officialInstall()
    const directory = application.getPath('feature.plugins.data', id)
    const lstat = fs.promises.lstat
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args: Parameters<typeof lstat>) => {
      if (args[0] === directory) throw Object.assign(new Error('Access denied'), { code: 'EACCES' })
      return lstat(...args)
    })
    await expect(confirm()).rejects.toThrow('Access denied')
    expect(pluginInstallationService.getById(id)).toBeNull()
  })

  it('blocks reserved names on direct import and refuses to inherit another plugin’s storage', async () => {
    const { id, confirm } = await officialInstall()
    for (const name of [id, 'builtin.unregistered']) {
      const target = path.join(tempRoot, name)
      createSamplePackage(target, { name })
      await expect(manager.installPackageDirect({ kind: 'local_dir', target })).rejects.toThrow(/built-in|reserved/)
    }
    await dbh.db.insert(pluginTable).values({ id, source: 'builtin' })
    pluginStorageService.setKv(id, 'existing', true)
    await expect(confirm()).rejects.toThrow('occupied')
    expect(pluginStorageService.listKv(id)).toHaveLength(1)
    expect(pluginInstallationService.getById(id)).toBeNull()
  })

  it('recovers enabled plugins after restarting the same manager with a fresh preparation signal', async () => {
    const publish = vi.fn()
    const { id, confirm } = await officialInstall(async (_, signal) => {
      signal.throwIfAborted()
      return { mcpKeys: [], publish, dispose: async () => {} }
    })
    await manager._doInit()
    await confirm()
    await manager.setEnabled(id, true)
    await manager._doStop()
    await manager._doInit()
    try {
      expect(manager.listPlugins().find((item) => item.id === id)?.runtimeState).toBe('active')
      expect(publish).toHaveBeenCalledTimes(2)
    } finally {
      await manager._doStop()
      await manager._doDestroy()
    }
  })

  it('auto-downloads, verifies and enables official Git and GitHub for v2.2.12 enabled built-ins without re-installing after uninstall', async () => {
    const fixture = await officialFixture(undefined, 'cherry.git')
    await fixture.publish(2, {
      revocations: [{ pluginId: 'cherry.github', integrity: fixture.releases[2].integrity }]
    })
    await dbh.db.insert(pluginTable).values([
      { id: 'builtin.vcs', source: 'builtin', enabled: true },
      { id: 'builtin.github', source: 'builtin', enabled: true }
    ])
    pluginStorageService.setKv('builtin.vcs', 'legacy', 'kept')
    pluginStorageService.setKv('builtin.github', 'legacy', 'kept')

    const prepared: string[] = []
    const prepare: PrepareOfficialPlugin = vi.fn(async (pkg) => {
      prepared.push(`${pkg.release.pluginId}@${pkg.release.version}`)
      return { mcpKeys: [], publish: vi.fn(), dispose: vi.fn(async () => {}) }
    })
    manager.configureOfficialPlugins(fixture.client(), prepare)
    await manager._doInit()
    try {
      await manager._doAllReady()
      expect(prepared).toEqual(['cherry.git@1.0.0', 'cherry.github@1.1.0'])
      expect(pluginInstallationService.getById('cherry.git')).toMatchObject({
        source: 'official',
        version: '1.0.0',
        installState: 'installed-enabled'
      })
      expect(pluginInstallationService.getById('cherry.github')).toMatchObject({
        source: 'official',
        version: '1.1.0',
        installState: 'installed-enabled'
      })
      expect(manager.listPlugins()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'cherry.git', installState: 'installed-enabled', runtimeState: 'active' }),
          expect.objectContaining({ id: 'cherry.github', installState: 'installed-enabled', runtimeState: 'active' })
        ])
      )
      expect(broadcastSpy).toHaveBeenCalledWith(
        'plugin.state_changed',
        expect.objectContaining({ id: 'cherry.git', installState: 'installed-enabled', runtimeState: 'active' })
      )
      expect(broadcastSpy).toHaveBeenCalledWith(
        'plugin.state_changed',
        expect.objectContaining({ id: 'cherry.github', installState: 'installed-enabled', runtimeState: 'active' })
      )
      const legacyRows = dbh.db
        .select()
        .from(pluginTable)
        .all()
        .filter((row) => row.id === 'builtin.vcs' || row.id === 'builtin.github')
      expect(legacyRows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'builtin.vcs', source: 'builtin', enabled: false }),
          expect.objectContaining({ id: 'builtin.github', source: 'builtin', enabled: false })
        ])
      )
      expect(pluginStorageService.getKv('builtin.vcs', 'legacy')?.value).toBe('kept')
      expect(pluginStorageService.getKv('builtin.github', 'legacy')?.value).toBe('kept')

      await manager.uninstall('cherry.git')
      await manager.uninstall('cherry.github')
      await manager._doStop()
      await manager._doDestroy()

      fixture.fetch.mockClear()
      BaseService.resetInstances()
      manager = new PluginManagerService()
      manager.configureOfficialPlugins(fixture.client(), prepare)
      await manager._doInit()
      await manager._doAllReady()
      expect(fixture.fetch).not.toHaveBeenCalled()
      expect(pluginInstallationService.getById('cherry.git')).toBeNull()
      expect(pluginInstallationService.getById('cherry.github')).toBeNull()
    } finally {
      if (manager.isReady) await manager._doStop()
      if (!manager.isDestroyed) await manager._doDestroy()
    }
  })

  it.each(['resume', 'disable', 'uninstall'] as const)(
    'preserves migration enablement across a closed WAL database and honors %s',
    async (action) => {
      const file = path.join(tempRoot, 'upgrade.db')
      await dbh.sqlite.backup(file)
      let sqlite: Database.Database
      const open = () => {
        sqlite = new Database(file)
        registerSqliteFunctions(sqlite)
        sqlite.pragma('journal_mode = WAL')
        sqlite.pragma('foreign_keys = ON')
        const db = drizzle({ client: sqlite, casing: 'snake_case' })
        MockMainDbServiceUtils.setDb(db)
        return db
      }
      const db = open()
      const fixture = await officialFixture(
        {
          server: (version) => `
            import { defineServerPlugin, os } from '@cherrystudio/plugin-sdk/server'
            export default defineServerPlugin({ id:'cherry.git', version:'${version}', setup(ctx) {
              ctx.registerRpcRouter({ release: os.handler(async () => '${version}') })
            } })
          `
        },
        'cherry.git'
      )
      db.insert(pluginTable).values({ id: 'builtin.vcs', source: 'builtin', enabled: true }).run()
      const started = Promise.withResolvers<void>()
      const interrupted = Promise.withResolvers<never>()
      manager.configureOfficialPlugins(fixture.client(), async (_pkg, signal) => {
        signal.addEventListener('abort', () => interrupted.reject(signal.reason), { once: true })
        started.resolve()
        return interrupted.promise
      })
      try {
        await manager._doInit()
        const migration = manager._doAllReady()
        await started.promise
        expect(db.select().from(pluginTable).all()).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: 'builtin.vcs', enabled: false })])
        )
        expect(manager.listPlugins().find((item) => item.id === 'cherry.git')?.runtimeState).toBe('dormant')
        if (action !== 'resume') {
          interrupted.reject(new Error('Plugin preparation failed'))
          await migration
          expect(manager.listPlugins().find((item) => item.id === 'cherry.git')?.runtimeState).toBe('faulted')
          if (action === 'disable') await manager.setEnabled('cherry.git', false)
          else await manager.uninstall('cherry.git')
        }
        await manager._doStop()
        await migration
        await manager._doDestroy()
        sqlite!.close()
        open()

        BaseService.resetInstances()
        registry = new PluginRegistryService()
        registry.registerProtectedDataPathsProvider(() => [])
        manager = new PluginManagerService()
        manager.configureOfficialPlugins(fixture.client(), prepareOfficialServer)
        await manager._doInit()
        await manager._doAllReady()
        const saved = pluginInstallationService.getById('cherry.git')
        const summary = manager.listPlugins().find((item) => item.id === 'cherry.git')
        if (action === 'resume') {
          expect(saved?.installState).toBe('installed-enabled')
          expect(summary?.runtimeState).toBe('active')
          expect(
            await pluginHandlers['plugin.rpc.call'](
              { pluginId: 'cherry.git', generation: summary!.generation, path: ['release'], input: undefined },
              { senderId: 'first' }
            )
          ).toEqual({ ok: true, data: '1.0.0' })
        } else if (action === 'disable') {
          expect(saved?.installState).toBe('installed-disabled')
          expect(summary?.runtimeState).toBe('dormant')
        } else {
          expect(saved).toBeNull()
          expect(summary).toBeUndefined()
        }
      } finally {
        interrupted.reject(new Error('Test cleanup'))
        if (manager.isReady) await manager._doStop()
        if (!manager.isDestroyed) await manager._doDestroy()
        sqlite!.close()
        MockMainDbServiceUtils.setDb(dbh.db)
      }
    }
  )

  it('skips automatic official download when retired built-ins are disabled or owned by a non-builtin source', async () => {
    const fixture = await officialFixture(undefined, 'cherry.git')
    await dbh.db.insert(pluginTable).values([
      { id: 'builtin.vcs', source: 'builtin', enabled: false },
      { id: 'builtin.github', source: 'local', enabled: true }
    ])
    const prepare: PrepareOfficialPlugin = vi.fn(async () => ({
      mcpKeys: [],
      publish: vi.fn(),
      dispose: vi.fn(async () => {})
    }))
    manager.configureOfficialPlugins(fixture.client(), prepare)
    await manager._doInit()
    try {
      await manager._doAllReady()
      expect(fixture.fetch).not.toHaveBeenCalled()
      expect(prepare).not.toHaveBeenCalled()
      expect(pluginInstallationService.getById('cherry.git')).toBeNull()
      expect(pluginInstallationService.getById('cherry.github')).toBeNull()
    } finally {
      await manager._doStop()
      await manager._doDestroy()
    }
  })

  it('retries retired built-in migration after offline startup and settles manual installs across uninstall', async () => {
    const fixture = await officialFixture(undefined, 'cherry.git')
    await dbh.db.insert(pluginTable).values([
      { id: 'builtin.vcs', source: 'builtin', enabled: true },
      { id: 'builtin.github', source: 'builtin', enabled: true }
    ])
    let offline = true
    const originalFetch = fixture.fetch.getMockImplementation()!
    fixture.fetch.mockImplementation(async (...args) => {
      if (offline) throw new Error('Network offline')
      return originalFetch(...args)
    })

    const prepare: PrepareOfficialPlugin = vi.fn(async () => ({
      mcpKeys: [],
      publish: vi.fn(),
      dispose: vi.fn(async () => {})
    }))
    manager.configureOfficialPlugins(fixture.client(), prepare)
    await manager._doInit()
    try {
      await manager._doAllReady()
      expect(pluginInstallationService.getById('cherry.git')).toBeNull()
      expect(pluginInstallationService.getById('cherry.github')).toBeNull()

      offline = false
      await manager.refreshOfficialCatalog()
      const gitPreview = await manager.previewOfficialInstall('cherry.git', '1.0.0', 'first')
      await manager.confirmOfficialInstall(gitPreview.previewId, 'first', gitPreview.capabilityDigest)
      await manager.uninstall('cherry.git')
      await manager._doStop()
      await manager._doDestroy()

      BaseService.resetInstances()
      manager = new PluginManagerService()
      manager.configureOfficialPlugins(fixture.client(), prepare)
      await manager._doInit()
      await manager._doAllReady()
      expect(pluginInstallationService.getById('cherry.git')).toBeNull()
      expect(pluginInstallationService.getById('cherry.github')).toMatchObject({
        source: 'official',
        version: '1.2.0',
        installState: 'installed-enabled'
      })
      expect(prepare).toHaveBeenCalledOnce()
    } finally {
      if (manager.isReady) await manager._doStop()
      if (!manager.isDestroyed) await manager._doDestroy()
    }
  })

  it('respects existing disabled official installations and non-official conflicts without overwriting or fetching', async () => {
    const fixture = await officialFixture(undefined, 'cherry.git')
    const prepare: PrepareOfficialPlugin = vi.fn(async () => ({
      mcpKeys: [],
      publish: vi.fn(),
      dispose: vi.fn(async () => {})
    }))
    manager.configureOfficialPlugins(fixture.client(), prepare)
    await manager.refreshOfficialCatalog()
    const preview = await manager.previewOfficialInstall('cherry.github', '1.0.0', 'first')
    await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
    await dbh.db.insert(pluginTable).values([
      { id: 'builtin.github', source: 'builtin', enabled: true },
      { id: 'builtin.vcs', source: 'builtin', enabled: true },
      { id: 'cherry.git', source: 'local', enabled: false }
    ])
    fixture.fetch.mockClear()

    await manager._doInit()
    try {
      await manager._doAllReady()
      expect(fixture.fetch).not.toHaveBeenCalled()
      expect(prepare).not.toHaveBeenCalled()
      expect(pluginInstallationService.getById('cherry.github')).toMatchObject({
        version: '1.0.0',
        installState: 'installed-disabled'
      })
      expect(dbh.db.select().from(pluginTable).all()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'builtin.github', source: 'builtin', enabled: false }),
          expect.objectContaining({ id: 'builtin.vcs', source: 'builtin', enabled: true }),
          expect.objectContaining({ id: 'cherry.git', source: 'local', enabled: false })
        ])
      )
    } finally {
      await manager._doStop()
      await manager._doDestroy()
    }
  })

  it('isolates per-plugin migration download failure so the other retired built-in still migrates', async () => {
    const fixture = await officialFixture(undefined, 'cherry.git')
    await dbh.db.insert(pluginTable).values([
      { id: 'builtin.vcs', source: 'builtin', enabled: true },
      { id: 'builtin.github', source: 'builtin', enabled: true }
    ])
    const gitRelease = fixture.releases.find((release) => release.pluginId === 'cherry.git')!
    const originalFetch = fixture.fetch.getMockImplementation()!
    fixture.fetch.mockImplementation(async (url, init) => {
      if (String(url) === gitRelease.assetUrl) return new Response(null, { status: 404 })
      return originalFetch(url, init)
    })

    const prepare: PrepareOfficialPlugin = vi.fn(async () => ({
      mcpKeys: [],
      publish: vi.fn(),
      dispose: vi.fn(async () => {})
    }))
    manager.configureOfficialPlugins(fixture.client(), prepare)
    await manager._doInit()
    try {
      await manager._doAllReady()
      expect(pluginInstallationService.getById('cherry.git')).toBeNull()
      expect(pluginInstallationService.getById('cherry.github')).toMatchObject({
        source: 'official',
        version: '1.2.0',
        installState: 'installed-enabled'
      })
      expect(dbh.db.select().from(pluginTable).all()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'builtin.vcs', source: 'builtin', enabled: true }),
          expect.objectContaining({ id: 'builtin.github', source: 'builtin', enabled: false })
        ])
      )
    } finally {
      await manager._doStop()
      await manager._doDestroy()
    }
  })

  async function approvedUpdate(enabled = true) {
    const fixture = await officialInstall()
    const { id } = fixture
    await fixture.confirm()
    if (enabled) await manager.setEnabled(id, true)
    const base = { version: fixture.preview.version, digest: fixture.preview.digest }
    const update = await manager.previewOfficialInstall(id, '1.1.0', 'first', { base })
    await manager.confirmOfficialInstall(update.previewId, 'first', update.capabilityDigest, false)
    const root = application.getPath('feature.plugins.packages', id)
    const file = path.join(root, 'pending.json')
    const restart = async (prepare: PrepareOfficialPlugin) => {
      await manager._doStop()
      BaseService.resetInstances()
      manager = new PluginManagerService()
      manager.configureOfficialPlugins(fixture.client(), prepare)
      await manager._doInit()
    }
    return { ...fixture, root, file, update, restart }
  }

  async function liveUpdate(prepare: PrepareOfficialPlugin = prepareOfficialServer, setup = '', imports = '') {
    const fixture = await officialFixture({
      server: (version) => `
        import { defineServerPlugin, os } from '@cherrystudio/plugin-sdk/server'
        ${imports}
        export default defineServerPlugin({ id:'cherry.github', version:'${version}', setup(ctx) {
          ctx.registerRpcRouter({ release: os.handler(async () => '${version}') })
          ${setup}
        } })
      `
    })
    const { client, id } = fixture
    manager.configureOfficialPlugins(client(), prepare)
    await manager.refreshOfficialCatalog()
    const first = await manager.previewOfficialInstall(id, '1.0.0', 'first')
    await manager.confirmOfficialInstall(first.previewId, 'first', first.capabilityDigest)
    await manager.setEnabled(id, true)
    const base = { version: first.version, digest: first.digest }
    const preview = (version = '1.1.0', expected = base) =>
      manager.previewOfficialInstall(id, version, 'first', { base: expected })
    const confirm = (item: Awaited<ReturnType<typeof preview>>) =>
      manager.confirmOfficialInstall(item.previewId, 'first', item.capabilityDigest, false)
    const retry = () =>
      pluginHandlers['plugin.official.retry_update']({ pluginId: id, version: '1.1.0', base }, { senderId: 'second' })
    return { ...fixture, preview, confirm, retry }
  }

  const serverImports = `import { Server, McpServer, inputRequired } from '@modelcontextprotocol/server'`

  async function hostedBridge(
    setup = `
      ctx.registerMcpServer('review',async () => {
        const server = new Server({name:'review',version:ctx.version}, {capabilities:{tools:{}}})
        server.setRequestHandler('tools/list', async () => ({
          tools:[{name:'get_pull_request', inputSchema:{type:'object'}, annotations:{readOnlyHint:true}}]
        }))
        server.setRequestHandler('tools/call', async ({params}, {mcpReq}) => {
          if (!mcpReq.inputResponses) return inputRequired({inputRequests:{workspace:inputRequired.listRoots()}})
          const uri = mcpReq.inputResponses.workspace.roots[0].uri
          return {content:[], structuredContent:{pluginId:ctx.pluginId, uri, number:params.arguments.number}}
        })
        return server
      })`,
    imports = ''
  ) {
    listToolsSpy.mockRestore()
    restoreClose()
    const catalog = (catalogServiceOverride = new McpCatalogService())
    const update = await liveUpdate(prepareOfficialServer, setup, serverImports + '\n' + imports)
    const { id } = update
    const [server] = mcpServerService.listBySourcePluginId(id)
    const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    for (const [i, agentId] of [a, b].entries()) {
      await dbh.db
        .insert(agentTable)
        .values({ id: agentId, type: 'claude-code', name: agentId, instructions: '', model: null, orderKey: 'a' + i })
    }
    for (const label of ['one', 'two']) {
      await dbh.db
        .insert(agentWorkspaceTable)
        .values({ id: label, name: label, path: path.join(tempRoot, label), orderKey: label })
      await dbh.db
        .insert(agentSessionTable)
        .values({ id: label, name: label, agentId: a, workspaceId: label, orderKey: label })
    }
    await dbh.db
      .insert(agentSessionTable)
      .values({ id: 'other', name: 'B', agentId: b, workspaceId: 'one', orderKey: 'other' })
    const bridge = (
      sid: string,
      agentId: string,
      copied = false,
      authorize?: Parameters<typeof buildAgentMcpServers>[12],
      target = server.id
    ) => {
      const agent = agentService.getAgent(agentId)!
      return buildAgentMcpServers(
        agentSessionService.getById(sid),
        copied ? { ...agent, mcps: [server.id] } : agent,
        new Set([target]),
        undefined,
        null,
        undefined,
        [],
        { sourceChannel: null, channels: [], allowAnyOwnedChannel: false },
        undefined,
        undefined,
        undefined,
        undefined,
        authorize
      )[target]
    }
    return { ...update, server, a, b, bridge, catalog }
  }

  async function connectBridge(endpoint: ReturnType<typeof buildAgentMcpServers>[string], legacy = false) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client(
      { name: 'mounted-agent', version: '1' },
      {
        versionNegotiation: legacy
          ? { mode: 'legacy' }
          : { mode: { pin: '2026-07-28' }, probe: { timeoutMs: 1000, maxRetries: 0 } }
      }
    )
    await endpoint.connect(serverTransport)
    try {
      await client.connect(clientTransport)
      return client
    } catch (error) {
      await client.close()
      throw error
    }
  }

  function deliveryHarness() {
    const delivery = new AgentSessionDeliveryService()
    vi.spyOn(delivery, 'kick').mockImplementation(() => {})
    const accept = vi.spyOn(delivery, 'accept')
    hostedServices.set('AgentSessionDeliveryService', delivery)
    hostedServices.set('AiStreamManager', { isWriteQuiesced: false })
    hostedServices.set('AgentSessionRuntimeService', {
      ...application.get('AgentSessionRuntimeService'),
      getExecutionHead: () => undefined,
      getMcpInteractionHost: (sessionId: string) => ({ windowId: 'main', topicId: sessionId, model: 'test' })
    })
    return accept
  }

  it('resumes an approved hosted Events watch from its checkpoint and pauses a changed descriptor', async () => {
    const { id, server, a, b, bridge, preview, confirm, catalog } = await hostedBridge(
      `
      ctx.registerMcpServer('review', () => {
        const events=new EventsExtension({checkIntervalMs:40})
        events.registerEvent('review.finished',{
          inputSchema:fromJsonSchema({type:'object',properties:{number:{type:'integer'}},required:['number']}),
          payloadSchema:fromJsonSchema({type:'object',properties:{result:{type:ctx.version==='1.2.0'?'boolean':'string'}}}),
          check(_ctx,{number},cursor) {
            if(cursor===null) return {events:[],cursor:'start'}
            const event={eventId:'original',data:{result:'PR '+number}}
            if(cursor==='start') return {events:[event,event],cursor:'42'}
            if(cursor==='42' && ctx.version==='1.1.0') return {events:[event,{eventId:'next',data:{result:'Rechecked'}}],cursor:'43',truncated:true}
            return {events:[],cursor}
          }
        })
        return new McpServer({name:'checks',version:ctx.version},{extensions:[events]})
      })
    `,
      `import { fromJsonSchema } from '@modelcontextprotocol/server'
      import { EventsExtension } from '@modelcontextprotocol/server/ext/events'`
    )
    const delivery = deliveryHarness()
    const service = new McpEventSubscriptionService()
    hostedServices.set('McpEventSubscriptionService', service)
    await service._doInit()
    const select = (active: boolean) => agentService.updateAgent(a, { mcps: active ? [server.id] : [] })
    select(true)
    const extensions = (agentId: string, sid: string) => bridge(sid, agentId, false, undefined, 'extensions')
    const one = await connectBridge(extensions(a, 'one'))
    const other = await connectBridge(extensions(b, 'other'))
    const events = async (client: Client) => {
      const list = await client.callTool({ name: 'mcp_events_list', arguments: { server_id: server.id } })
      if (list.content[0]?.type !== 'text') throw new Error('Missing events catalog')
      return JSON.parse(list.content[0].text).events
    }
    const args = {
      server_id: server.id,
      event_name: 'review.finished',
      instruction: 'Watch PR',
      lifecycle: 'persistent',
      arguments: { number: 42 },
      debounce_ms: 200
    }
    const approve = vi.fn()
    const request = async (mode: 'deny' | 'unmount' | 'allow') => {
      const mcp = await createDurableMcp({ extensions: extensions(a, 'one') })
      try {
        const tool = mcp.extension.tools!.find((tool) => tool.name === 'mcp__extensions__mcp_events_watch')!
        const thread = runtimeId<'thread'>('root')
        const signal = new AbortController().signal
        const gate = createPiInteractionPorts({
          root: () => thread,
          approval: {
            sessionId: 'one',
            workspacePath: path.join(tempRoot, 'one'),
            agentDataPath: tempRoot,
            additionalReadOnlyRoots: [],
            getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
            getPermissionMode: () => 'default',
            isDisabled: () => false,
            mcp: mcp.metadata,
            mountedServers: new Set(['extensions'])
          },
          toolCallIdentity: async () => ({ toolCallId: mode }),
          emit(event) {
            if (event.type !== 'tool-approval-request') return
            approve(mode)
            if (mode === 'unmount') {
              select(false)
              select(true)
            }
            toolApprovalRegistry.dispatch(event.request.approvalId, { approved: mode !== 'deny' })
          }
        })
        const key = callKeyOf(mode)
        const result = await gate.approvals.authorize(
          { thread, key, tool: tool.name, args, nested: false, signal },
          async () => false,
          (ask) => ask()
        )
        if (result.kind !== 'granted') return false
        await tool.execute(args, { conversationId: thread, taskId: key } as never, { abortSignal: signal } as never)
        return true
      } finally {
        await mcp.close()
      }
    }
    try {
      await catalog.refreshTools(server.id)
      expect(catalog.listTools(server.id, { includeDisabled: false, audience: 'model' })).toEqual([])
      expect(await service.listCatalog(server.id)).toEqual([])
      await expect(runtime.listEvents(server.id)).rejects.toThrow()
      expect(await events(one)).toMatchObject([{ name: 'review.finished', serverId: server.id, supported: true }])
      expect(await events(other)).toEqual([])
      expect((await other.callTool({ name: 'mcp_events_watch', arguments: args })).isError).toBe(true)
      expect(
        (await one.callTool({ name: 'mcp_events_watch', arguments: { ...args, arguments: { number: 'wrong' } } }))
          .isError
      ).toBe(true)
      expect(await request('deny')).toBe(false)
      expect(await request('unmount')).toBe(false)
      expect(service.listSubscriptions()).toEqual([])
      expect(delivery).not.toHaveBeenCalled()
      expect(await request('allow')).toBe(true)
      expect(approve.mock.calls.flat()).toEqual(['deny', 'unmount', 'allow'])
      expect(service.listSubscriptions()).toMatchObject([{ status: 'active', agentId: a, sessionId: 'one' }])
      await vi.waitFor(() => expect(delivery).toHaveBeenCalledTimes(1), { timeout: 3500 })
      expect(delivery.mock.calls[0][0]).toMatchObject({
        receiverSessionId: 'one',
        wakeupKind: 'mcp-events',
        readonlyEventTurn: true,
        autoApproveHeadlessTools: false
      })
      expect(delivery.mock.calls[0][0].content?.match(/PR 42/g)).toHaveLength(1)
      const upgrade = await preview()
      expect(await confirm(upgrade)).toMatchObject({ version: '1.1.0' })
      await vi.waitFor(() => expect(delivery).toHaveBeenCalledTimes(2), { timeout: 3500 })
      const next = delivery.mock.calls[1][0].content
      expect(next).toContain('truncated=true')
      expect(next).toContain('Rechecked')
      expect(next).not.toContain('PR 42')
      const incompatible = await preview('1.2.0', { version: upgrade.version, digest: upgrade.digest })
      expect(await confirm(incompatible)).toMatchObject({ version: '1.2.0' })
      await vi.waitFor(() =>
        expect(service.listSubscriptions()).toMatchObject([{ status: 'paused', lastErrorCode: 'server_changed' }])
      )
      expect(await request('allow')).toBe(true)
      select(false)
      select(true)
      service.recoverActiveSubscriptions()
      expect(service.listSubscriptions().map((row) => row.status)).toEqual(['paused', 'paused'])
      expect(delivery).toHaveBeenCalledTimes(2)
    } finally {
      await Promise.all([one.close(), other.close()])
      await service._doStop()
      await manager.setEnabled(id, false)
    }
  }, 15000)

  it('coordinates hosted Tasks on the issuing connection and delivers input and results only to their owner', async () => {
    const { id, server, a, b, bridge, catalog } = await hostedBridge(
      `
      ctx.registerMcpServer('review', () => {
        const store=new InMemoryTaskStore()
        const tasks=new TasksExtension(store)
        const events=new EventsExtension()
        events.registerEvent('review.finished',{emitOnly:true,payloadSchema:fromJsonSchema({type:'object'})})
        const skills=new SkillsExtension({source:{async list(){return {skills:[]}},async get(){},async read(){}}})
        const mcp=new McpServer({name:'reviews',version:ctx.version},{extensions:[events,skills,tasks]})
        mcp.server.onclose=()=>store.close()
        mcp.registerPrompt('review',{},async()=>({messages:[{role:'user',content:{type:'text',text:'Review this'}}]}))
        mcp.registerTool('now',{},async()=>({content:[{type:'text',text:'inline'}]}))
        mcp.registerTool('review', {inputSchema:fromJsonSchema({type:'object',properties:{ask:{type:'boolean'}}})},async ({ask},request)=>{
          const task = await tasks.create(request,{pollIntervalMs:1000,ttlMs:60000})
          const handle=store.handle(task.taskId)
          await handle.status('Checking')
          if(ask) void handle.requireInput({workspace:inputRequired.listRoots(),confirm:{method:'elicitation/create',params:{
            mode:'form',message:'Which team?',requestedSchema:{type:'object',properties:{team:{type:'string'}},required:['team']}
          }}}).then(({confirm,workspace})=>handle.complete({content:[{type:'text',text:confirm.content.team}],structuredContent:{root:workspace.roots[0]?.uri}})).catch(()=>{})
          return task
        })
        return mcp
      })
    `,
      `import { fromJsonSchema } from '@modelcontextprotocol/server'
      import { TasksExtension, InMemoryTaskStore } from '@modelcontextprotocol/server/ext/tasks'
      import { EventsExtension } from '@modelcontextprotocol/server/ext/events'
      import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills'`
    )
    const delivery = deliveryHarness()
    const tasks = new McpTaskService()
    MockApplicationUtils.setService('McpTaskService', tasks)
    onTestFinished(() => MockApplicationUtils.clearService('McpTaskService'))
    await tasks._doInit()
    tasks.setFastPathMsForTesting(0)
    agentService.updateAgent(a, { mcps: [server.id] })
    agentService.updateAgent(b, { mcps: [server.id] })
    const [one, other] = await Promise.all([connectBridge(bridge('one', a)), connectBridge(bridge('other', b), true)])
    const cancel = vi.spyOn(runtime, 'cancelTask')
    const reply = Promise.withResolvers<Awaited<ReturnType<McpRuntimeService['requestInteraction']>>>()
    const interaction = vi.spyOn(runtime, 'requestInteraction').mockReturnValue(reply.promise)
    const start = async (client: Client, ask = false) => {
      const result = await client.callTool({ name: 'review', arguments: { ask } })
      const block = result.content[0]
      if (block.type !== 'text') throw new Error('Expected task summary')
      const { mcpTask } = JSON.parse(block.text)
      expect(mcpTask).toMatchObject({ serverId: server.id, detached: true })
      return mcpTask.taskId as string
    }
    try {
      await catalog.refreshTools(server.id)
      expect(runtime.getConnectedServerCapabilities(server.id)).toMatchObject({
        tools: {},
        resources: {},
        prompts: {},
        extensions: {
          'io.modelcontextprotocol/events': {},
          'io.modelcontextprotocol/skills': {},
          'io.modelcontextprotocol/tasks': {}
        }
      })
      expect((await one.callTool({ name: 'now', arguments: {} })).content).toEqual([{ type: 'text', text: 'inline' }])
      expect(tasks.listTasks({ includeTerminal: true })).toEqual([])
      const [first, second] = await Promise.all([start(one, true), start(other)])
      const detail = (sessionId?: string) =>
        mcpAutomationHandlers['/mcp-tasks/:id'].GET({
          params: { id: first },
          query: sessionId ? { sessionId } : undefined,
          body: undefined
        })
      const sender = { senderId: 'desktop' }
      expect(await detail()).toBeNull()
      expect(await detail('other')).toBeNull()
      expect(await detail('one')).toMatchObject({ id: first, sessionId: 'one', agentId: a })
      expect(await tasks.getTask(first, { sessionId: 'two', refresh: true })).toBeNull()
      expect(await tasks.getTask(first)).toBeNull()
      expect(tasks.listTasks()).toEqual([])
      expect(await mcpHandlers['mcp.task.cancel']({ taskId: first }, sender)).toBe(false)
      expect(await tasks.cancelTask(first, { sessionId: 'other' })).toBe(false)
      expect(await tasks.getTask(second, { sessionId: 'other', refresh: true })).toMatchObject({
        status: 'working',
        statusMessage: 'Checking',
        agentId: b
      })
      const pending = await tasks.getTask(first, { sessionId: 'one', refresh: true })
      expect(pending).toMatchObject({ status: 'input_required', sessionId: 'one', agentId: a })
      expect(interaction).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: first, topicId: 'one', kind: 'elicitation' })
      )
      const foreignAnswer = {
        taskId: first,
        decision: 'accept' as const,
        questionDigest: pending?.questionDigest ?? undefined,
        value: { team: 'wrong' }
      }
      expect(await mcpHandlers['mcp.task.respond_input'](foreignAnswer, sender)).toBe(false)
      expect(await mcpHandlers['mcp.task.respond_input']({ ...foreignAnswer, sessionId: 'other' }, sender)).toBe(false)
      await expect(
        tasks.respondToTaskInput({
          taskId: first,
          sessionId: 'one',
          decision: 'accept',
          value: { team: 'wrong' },
          questionDigest: 'stale'
        })
      ).rejects.toThrow(/changed/)
      reply.resolve({ requestId: 'team', decision: 'accept', value: { team: 'Reviewers' } })
      await vi.waitFor(
        async () =>
          expect(await tasks.getTask(first, { sessionId: 'one', refresh: true })).toMatchObject({
            status: 'completed',
            result: {
              content: [{ text: 'Reviewers' }],
              structuredContent: { root: pathToFileURL(path.join(tempRoot, 'one')).href }
            }
          }),
        { timeout: 3000 }
      )
      expect(delivery).toHaveBeenCalledWith(
        expect.objectContaining({ receiverSessionId: 'one', wakeupKind: 'mcp-task' })
      )
      expect(interaction).toHaveBeenCalledTimes(1)
      const count = delivery.mock.calls.length
      const third = await start(one)
      const active = await tasks.getTask(third, { sessionId: 'one' })
      agentService.updateAgent(a, { mcps: [] })
      agentService.updateAgent(a, { mcps: [server.id] })
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(server.id, active?.remoteTaskId, expect.anything()))
      expect(await tasks.getTask(third, { sessionId: 'one', refresh: true })).toMatchObject({
        status: 'cancelled',
        result: null
      })
      expect(tasks.listTasks({ sessionId: 'other' })).toMatchObject([{ id: second, status: 'working' }])
      tasks.flushPendingWakeups()
      expect(delivery.mock.calls).toHaveLength(count)
      expect(await mcpHandlers['mcp.task.cancel']({ taskId: second, sessionId: 'other' }, sender)).toBe(true)
      expect(await tasks.getTask(second, { sessionId: 'other' })).toMatchObject({ status: 'cancelled' })
      const last = await start(other)
      const before = delivery.mock.calls.length
      await manager.setEnabled(id, false)
      await manager.setEnabled(id, true)
      await catalog.refreshTools(server.id)
      expect(await tasks.getTask(last, { sessionId: 'other', refresh: true })).toMatchObject({
        status: 'cancelled',
        result: null
      })
      tasks.flushPendingWakeups()
      expect(delivery.mock.calls).toHaveLength(before)
    } finally {
      reply.resolve({ requestId: 'team', decision: 'cancel' })
      await Promise.all([one.close(), other.close()])
      await tasks._doStop()
      await manager.setEnabled(id, false)
    }
  })

  it('loads paginated hosted Skills through the Agent tools and never exposes their template to direct reads', async () => {
    const { id, server, a, b, bridge } = await hostedBridge(
      `
      ctx.registerMcpServer('review', async () => {
        const files = {
          'SKILL.md':'---\\nname: review\\ndescription: Review a patch\\n---\\nRead references/info.md.',
          'references/info.md':'Only the verified attachment.'
        }
        const baseUri = 'docs://workflows/'
        const entry = await skillEntry('review',files,{baseUri})
        const skills = new SkillsExtension({baseUri,source:{
          async list({cursor}) {return cursor === 'page-2' ? {skills:[entry]} : {skills:[],nextCursor:'page-2'}},
          async get(uri) {return uri === entry.uri ? entry : undefined},
          async listResources() { return [{name:'review',uri:entry.uri}] },
          async read(uri) {return {text:files[uri.slice((baseUri+'review/').length)] ?? 'not in the manifest'}}
        }})
        return new McpServer({name:'workflows',version:ctx.version},{extensions:[skills]})
      })
    `,
      `import { SkillsExtension, skillEntry } from '@modelcontextprotocol/server/ext/skills'`
    )
    agentService.updateAgent(a, { mcps: [server.id] })
    const agentSkills = (agentId: string, sessionId: string) =>
      connectMcpTestClient(() => {
        const tools = new SdkServer({ name: 'extensions', version: '1' })
        registerRemoteMcpSkills(tools, agentId, sessionId)
        return tools
      })
    const [one, other, direct] = await Promise.all([
      agentSkills(a, 'one'),
      agentSkills(b, 'other'),
      connectBridge(bridge('one', a))
    ])
    const skillUri = 'docs://workflows/review/SKILL.md'
    const fileUri = 'docs://workflows/review/references/info.md'
    const identity = { server_id: server.id, skill_uri: skillUri }
    const discover = (owner?: { agentId: string; sessionId: string }, includeDisabled = false) =>
      mcpHandlers['mcp.server.list_skills'](
        { serverId: server.id, requestId: crypto.randomUUID(), owner, includeDisabled },
        { senderId: 'desktop' }
      )
    const owner = { agentId: a, sessionId: 'one' }
    const read = (uri: string, client = one) =>
      client.callTool({ name: 'read_mcp_skill_file', arguments: { ...identity, resource_uri: uri } })
    const list = (client: Client) => client.callTool({ name: 'list_mcp_skills', arguments: {} })
    const parse = (result: Awaited<ReturnType<typeof list>>) => {
      expect(result.isError).not.toBe(true)
      const block = result.content[0]
      if (block.type !== 'text') throw new Error('Missing skill response')
      return JSON.parse(block.text)
    }
    try {
      expect((await direct.listTools()).tools).toEqual([])
      expect((await direct.listResources()).resources).toEqual([])
      expect((await direct.listResourceTemplates()).resourceTemplates).toEqual([])
      expect(await discover()).toEqual([])
      expect(await discover({ agentId: b, sessionId: 'other' })).toEqual([])
      expect(await discover({ agentId: b, sessionId: 'one' })).toEqual([])
      expect(await discover(owner)).toMatchObject([{ serverId: server.id, uri: skillUri }])
      expect(parse(await list(one))).toMatchObject([{ serverId: server.id, skills: [{ ...identity, name: 'review' }] }])
      expect(parse(await list(other))).toEqual([])
      expect((await read(fileUri, other)).isError).toBe(true)
      expect(parse(await one.callTool({ name: 'load_mcp_skill', arguments: identity }))).toMatchObject({
        entry: { serverId: server.id, uri: skillUri },
        content: { text: expect.stringContaining('Read references/info.md.') }
      })
      expect(parse(await read(fileUri))).toMatchObject({
        origin: { serverId: server.id, skillUri },
        content: { text: 'Only the verified attachment.' }
      })
      for (const uri of ['docs://workflows/review/unlisted.md', 'docs://workflows/review/%2e%2e/other.md']) {
        expect((await read(uri)).isError).toBe(true)
      }
      for (const uri of [skillUri, fileUri]) await expect(direct.readResource({ uri })).rejects.toThrow()
      await expect(runtime.getSkill(server.id, skillUri)).rejects.toThrow()
      const get = runtime.getSkill.bind(runtime)
      vi.spyOn(runtime, 'getSkill').mockImplementationOnce(async (...args) => {
        const entry = await get(...args)
        agentService.updateAgent(a, { mcps: [] })
        agentService.updateAgent(a, { mcps: [server.id] })
        return entry
      })
      expect((await read(fileUri)).isError).toBe(true)
      expect(parse(await read(fileUri))).toMatchObject({ content: { text: 'Only the verified attachment.' } })
      mcpServerService.update(server.id, { skillPermissions: { [skillUri]: 'disabled' } })
      expect(await discover(owner, true)).toEqual([])
      expect(parse(await list(one))).toEqual([{ serverId: server.id, skills: [] }])
      expect((await read(fileUri)).isError).toBe(true)
    } finally {
      await Promise.all([one.close(), other.close(), direct.close()])
      await manager.setEnabled(id, false)
    }
  })

  it('admits only published hosted resources and prompts and invalidates old mounts', async () => {
    const { id, server, a, b, bridge } = await hostedBridge(`
      ctx.registerMcpServer('review', () => {
        const server = new Server({name:'docs',version:'1'}, {capabilities:{
          resources:{subscribe:true, listChanged:true}, prompts:{listChanged:true}
        }})
        server.setRequestHandler('resources/list', async () => ({resources:[
          {name:'notes',uri:'docs://notes'}, {name:'app',uri:'ui://private/app'}
        ]}))
        server.setRequestHandler('resources/templates/list', async () => ({
          resourceTemplates:[{name:'item',uriTemplate:'docs://items/{id}'}]
        }))
        server.setRequestHandler('resources/read', async ({params:{uri}}) => {
          if (uri === 'docs://items/change') {
            await server.sendResourceUpdated({uri:'docs://notes'})
            await server.sendResourceListChanged()
            await server.sendPromptListChanged()
          }
          return {contents:[{uri:uri === 'docs://items/mismatch' ? 'docs://other' : uri, text:uri}]}
        })
        server.setRequestHandler('prompts/list', async () => ({
          prompts:[{name:'review',arguments:[{name:'id',required:true}]}]
        }))
        server.setRequestHandler('prompts/get', async ({params}) => ({
          messages:[{role:'user',content:{type:'text',text:'Review '+params.arguments.id}}]
        }))
        return server
      })
    `)
    agentService.updateAgent(a, { mcps: [server.id] })
    agentService.updateAgent(b, { mcps: [server.id] })
    const one = await connectBridge(bridge('one', a), true)
    const other = await connectBridge(bridge('other', b))
    const read = (client: Client, uri: string) => client.readResource({ uri }, { cacheMode: 'refresh' })
    const prompt = (client: Client, name: string) => client.getPrompt({ name, arguments: { id: '42' } })
    try {
      const window = { senderId: 'desktop' }
      const source = { serverId: server.id, owner: { agentId: a, sessionId: 'one' } }
      const foreign = { serverId: server.id, owner: { agentId: b, sessionId: 'one' } }
      const preview = (input: typeof source, uri = 'docs://notes') =>
        mcpHandlers['mcp.server.read_resource_preview']({ ...input, uri, maxChars: 4 }, window)
      const render = (input: typeof source) =>
        mcpHandlers['mcp.server.get_prompt']({ ...input, name: 'review', args: { id: '42' } }, window)
      for (const input of [{ serverId: server.id }, foreign]) {
        expect(await mcpHandlers['mcp.server.list_resources'](input, window)).toEqual([])
        expect(await mcpHandlers['mcp.server.list_prompts'](input, window)).toEqual([])
      }
      expect(await mcpHandlers['mcp.server.list_resources'](source, window)).toMatchObject([
        { serverId: server.id, uri: 'docs://notes' }
      ])
      expect(await mcpHandlers['mcp.server.list_prompts'](source, window)).toMatchObject([
        { serverId: server.id, name: 'review' }
      ])
      expect(await preview(source)).toMatchObject({ text: 'docs', totalChars: 12 })
      expect(await render(source)).toMatchObject({ messages: [{ content: { text: 'Review 42' } }] })
      await expect(preview(source, 'ui://private/app')).rejects.toThrow()
      await expect(preview(foreign)).rejects.toThrow()
      await expect(render(foreign)).rejects.toThrow()
      expect(one.getServerCapabilities()).toMatchObject({
        resources: { subscribe: true },
        prompts: { listChanged: true }
      })
      expect(one.getServerCapabilities()?.tools).toBeUndefined()
      expect(other.getServerCapabilities()?.tools).toBeUndefined()
      expect((await other.listTools()).tools).toEqual([])
      expect((await one.listResources()).resources).toEqual([{ name: 'notes', uri: 'docs://notes' }])
      expect((await other.listResourceTemplates()).resourceTemplates).toEqual([
        { name: 'item', uriTemplate: 'docs://items/{id}' }
      ])
      expect(await read(one, 'docs://notes')).toMatchObject({ contents: [{ text: 'docs://notes' }] })
      expect(await read(other, 'docs://items/42')).toMatchObject({ contents: [{ text: 'docs://items/42' }] })
      expect((await other.listPrompts()).prompts).toMatchObject([
        { name: 'review', arguments: [{ name: 'id', required: true }] }
      ])
      expect(await prompt(one, 'review')).toMatchObject({
        messages: [{ role: 'user', content: { text: 'Review 42' } }]
      })
      for (const uri of ['docs://private', 'docs://items/mismatch', 'ui://private/app'])
        await expect(read(one, uri)).rejects.toThrow()
      await expect(prompt(other, 'private')).rejects.toThrow()
      const modernUpdated = vi.fn()
      const catalogChanged = vi.fn()
      other.setNotificationHandler('notifications/resources/updated', ({ params }) => modernUpdated(params.uri))
      other.setNotificationHandler('notifications/resources/list_changed', () => catalogChanged('resources'))
      other.setNotificationHandler('notifications/prompts/list_changed', () => catalogChanged('prompts'))
      const stream = await other.listen({
        resourceSubscriptions: ['docs://notes', 'docs://private'],
        resourcesListChanged: true,
        promptsListChanged: true
      })
      expect(stream.honoredFilter.resourceSubscriptions).toEqual(['docs://notes'])
      await read(other, 'docs://items/change')
      await vi.waitFor(
        () => {
          expect(modernUpdated).toHaveBeenCalledWith('docs://notes')
          expect(catalogChanged).toHaveBeenCalledWith('resources')
          expect(catalogChanged).toHaveBeenCalledWith('prompts')
        },
        { timeout: 2500 }
      )
      await stream.close()
      const updated = vi.fn()
      one.setNotificationHandler('notifications/resources/updated', ({ params }) => updated(params.uri))
      await expect(one.subscribeResource({ uri: 'docs://private' })).rejects.toThrow()
      await one.subscribeResource({ uri: 'docs://notes' })
      await read(other, 'docs://items/change')
      await vi.waitFor(() => expect(updated).toHaveBeenCalledWith('docs://notes'))
      await expect(
        runtime.getResource({ serverId: server.id, uri: 'docs://notes', interactionContext: { sessionId: 'one' } })
      ).rejects.toThrow()
      await expect(runtime.getPrompt({ serverId: server.id, name: 'review', args: { id: '42' } })).rejects.toThrow()
      expect(await runtime.listPrompts(server.id)).toEqual([])
      expect(await runtime.listResources(server.id)).toEqual([])
      agentService.updateAgent(a, { mcps: [] })
      agentService.updateAgent(a, { mcps: [server.id] })
      await expect(read(one, 'docs://notes')).rejects.toThrow()
      await expect(prompt(one, 'review')).rejects.toThrow()
      await read(other, 'docs://items/change')
      expect(updated).toHaveBeenCalledTimes(1)
      expect(modernUpdated).toHaveBeenCalledTimes(1)
      expect(await prompt(other, 'review')).toMatchObject({ messages: [{ content: { text: 'Review 42' } }] })
      const finalWatch = await other.listen({ resourceSubscriptions: ['docs://notes'] })
      expect(finalWatch.honoredFilter.resourceSubscriptions).toEqual(['docs://notes'])
      await manager.uninstall(id)
      expect(mcpServerService.listBySourcePluginId(id)).toEqual([])
      await expect(read(other, 'docs://notes')).rejects.toThrow()
      await expect(prompt(other, 'review')).rejects.toThrow()
      await finalWatch.close()
    } finally {
      await Promise.all([one.close(), other.close()])
      if (registry.getHostedMcpServer(id, server.id)) await manager.setEnabled(id, false)
    }
  })

  it('binds each hosted bridge to the mounted Agent and session, independent of pages and other requests', async () => {
    const { id, server, a, b, bridge, catalog } = await hostedBridge()
    expect(bridge('one', a)).toBeUndefined()
    agentService.updateAgent(a, { mcps: [server.id] })
    expect(bridge('other', b)).toBeUndefined()
    expect(bridge('other', b, true)).toBeUndefined()
    expect(bridge('other', a)).toBeUndefined()
    const clients: Client[] = []
    const connect = async (sid: string, legacy: boolean) => {
      const [c, s] = InMemoryTransport.createLinkedPair()
      const client = new Client(
        { name: 'agent', version: '1' },
        {
          versionNegotiation: legacy
            ? { mode: 'legacy' }
            : { mode: { pin: '2026-07-28' }, probe: { timeoutMs: 1000, maxRetries: 0 } }
        }
      )
      clients.push(client)
      await bridge(sid, a).connect(s)
      await client.connect(c)
      return client
    }
    try {
      const [one, two] = await Promise.all([connect('one', false), connect('two', true)])
      const list = async (client: Client) =>
        (await client.listTools({}, { cacheMode: 'refresh' })).tools.map((t) => t.name)
      await catalog.refreshTools(server.id)
      expect(await list(one)).toEqual(['get_pull_request'])
      expect(await list(two)).toEqual(['get_pull_request'])
      const read = (client: Client) =>
        client.callTool({
          name: 'get_pull_request',
          arguments: { number: 42, sessionId: 'other', workspacePath: 'forged' },
          _meta: { agentId: b, sessionId: 'other', workspacePath: 'forged' }
        })
      const expected = (sid: string) => ({
        structuredContent: { pluginId: id, uri: pathToFileURL(path.join(tempRoot, sid)).href, number: 42 }
      })
      expect(await Promise.all([read(one), read(two)])).toMatchObject([expected('one'), expected('two')])
      agentService.updateAgent(a, { mcps: [] })
      expect(await list(one)).toEqual([])
      await expect(read(two)).rejects.toThrow()
      agentService.updateAgent(a, { mcps: [server.id] })
      await expect(read(two)).rejects.toThrow()
      const fresh = await connect('two', true)
      expect(await list(fresh)).toEqual(['get_pull_request'])
      expect(await read(fresh)).toMatchObject(expected('two'))
    } finally {
      await Promise.all(clients.map((client) => client.close()))
      await manager.setEnabled(id, false)
    }
  })

  it('keeps the Agent available during a slow hosted handshake and negotiates all capabilities on reconnect', async () => {
    const { id, server, a, bridge, catalog } = await hostedBridge(`
      ctx.registerMcpServer('review', () => {
        const mcp = new McpServer({name:'notes',version:ctx.version})
        mcp.registerPrompt('review',{},async()=>({messages:[{role:'user',content:{type:'text',text:'Ready'}}]}))
        return mcp
      })
    `)
    agentService.updateAgent(a, { mcps: [server.id] })
    const entry = registry.getHostedMcpServer(id, server.id)!
    const open = entry.open.bind(entry)
    const release = Promise.withResolvers<void>()
    vi.spyOn(entry, 'open').mockImplementationOnce(async (context) => {
      await release.promise
      return open(context)
    })
    try {
      const pending = await connectBridge(bridge('one', a))
      try {
        expect((await pending.listTools()).tools).toEqual([])
        expect(pending.getServerCapabilities()?.prompts).toBeUndefined()
      } finally {
        await pending.close()
      }
      release.resolve()
      await catalog.warmToolsCache(server.id)
      const client = await connectBridge(bridge('one', a))
      try {
        expect(client.getServerCapabilities()?.tools).toBeUndefined()
        expect(client.getServerCapabilities()?.resources).toBeUndefined()
        expect((await client.listPrompts()).prompts).toMatchObject([{ name: 'review' }])
      } finally {
        await client.close()
      }
    } finally {
      release.resolve()
      await manager.setEnabled(id, false)
    }
  })

  it('defers a live update while a hosted server factory is opening and closes the instance once', async () => {
    const { id, server, catalog, preview, confirm, retry } = await hostedBridge()
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const entry = registry.getHostedMcpServer(id, server.id)!
    const open = entry.open.bind(entry)
    const closed = vi.fn()
    vi.spyOn(entry, 'open').mockImplementationOnce(async (context) => {
      const instance = await open(context)
      const protocol = 'server' in instance ? instance.server : instance
      protocol.onclose = closed
      started.resolve()
      await release.promise
      return instance
    })
    const upgrade = await preview()
    const discovery = catalog.refreshTools(server.id)
    try {
      await started.promise
      expect(await confirm(upgrade)).toMatchObject({ version: '1.0.0' })
      expect((await manager.getCatalogItem(id))?.official?.pending?.timing).toBe('busy')
      expect(entry.signal.aborted).toBe(false)
      release.resolve()
      await discovery
      expect(await retry()).toMatchObject({ version: '1.1.0' })
      expect(closed).toHaveBeenCalledTimes(1)
      expect(entry.signal.aborted).toBe(true)
    } finally {
      release.resolve()
      await discovery.catch(() => undefined)
      await manager.setEnabled(id, false)
    }
  })

  it('cancels only the unmounted Agent and defers a live update until the other hosted call finishes', async () => {
    const { id, server, a, b, bridge, catalog, preview, confirm, retry } = await hostedBridge()
    const release = Promise.withResolvers<void>()
    const calls = new Map<string, AbortSignal>()
    const instance = new Server({ name: 'review', version: '1' }, { capabilities: { tools: {} } })
    instance.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'get_pull_request', inputSchema: { type: 'object' } }]
    }))
    const callTool = vi.fn(async (label: string, signal: AbortSignal) => {
      calls.set(label, signal)
      await release.promise
      return { content: [{ type: 'text' as const, text: label }] }
    })
    instance.setRequestHandler('tools/call', ({ params }, ctx) =>
      callTool(String(params.arguments?.label), ctx.mcpReq.signal)
    )
    const endpoint = registry.getHostedMcpServer(id, server.id)!
    vi.spyOn(endpoint, 'open').mockReturnValue(instance)
    const clients: Client[] = []
    const connect = async (sid: string, agentId: string) => {
      agentService.updateAgent(agentId, { mcps: [server.id] })
      const client = new Client({ name: 'agent', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
      clients.push(client)
      const [c, s] = InMemoryTransport.createLinkedPair()
      await bridge(sid, agentId).connect(s)
      await client.connect(c)
      return client
    }
    try {
      await catalog.refreshTools(server.id)
      const update = await preview()
      const [one, other] = await Promise.all([connect('one', a), connect('other', b)])
      const read = (client: Client, label: string) =>
        client.callTool({ name: 'get_pull_request', arguments: { label } })
      const outcomes = Promise.allSettled([read(one, a), read(other, b)])
      await vi.waitFor(() => expect(calls.size).toBe(2))
      agentService.updateAgent(a, { mcps: [] })
      expect(calls.get(a)!.aborted).toBe(true)
      expect(calls.get(b)!.aborted).toBe(false)
      expect(await confirm(update)).toMatchObject({ version: '1.0.0' })
      expect((await manager.getCatalogItem(id))?.official?.pending?.timing).toBe('busy')
      release.resolve()
      expect(await outcomes).toMatchObject([
        { status: 'rejected' },
        { status: 'fulfilled', value: { content: [{ text: b }] } }
      ])
      expect(await retry()).toMatchObject({ version: '1.1.0' })
      await expect(read(other, b)).rejects.toThrow()
      expect(callTool).toHaveBeenCalledTimes(2)
      expect(endpoint.signal.aborted).toBe(true)
    } finally {
      release.resolve()
      await Promise.all(clients.map((c) => c.close()))
      await manager.setEnabled(id, false)
    }
  })

  const hostedCallers = [
    ['Claude Code', 'parent'],
    ['Claude Code', 'child'],
    ['Pi Durable', 'parent'],
    ['Pi Durable', 'child']
  ] as const
  it.each(hostedCallers)('rechecks a hosted approval before the %s %s can dispatch it', async (runtimeName, caller) => {
    const { id, server, a, bridge, catalog } = await hostedBridge()
    const name = 'get_pull_request'
    const args = { number: 42 }
    const callTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'PR 42' }] }))
    const instance = new Server({ name: 'review', version: '1' }, { capabilities: { tools: {} } })
    instance.setRequestHandler('tools/list', async () => ({
      tools: [{ name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }]
    }))
    instance.setRequestHandler('tools/call', callTool)
    vi.spyOn(registry.getHostedMcpServer(id, server.id)!, 'open').mockReturnValue(instance)
    const select = (enabled: boolean) => agentService.updateAgent(a, { mcps: enabled ? [server.id] : [] })
    const configure = (enabled: boolean) =>
      mcpServerService.update(server.id, { toolSettings: { [name]: { autoApprove: false, enabled } } })
    select(true)
    configure(true)
    await catalog.refreshTools(server.id)
    const state = () => ({ currentTurn: 'interactive' as const, userResponse: 'stream' as const })
    const input = {
      sessionId: 'one',
      workspacePath: path.join(tempRoot, 'one'),
      agentDataPath: tempRoot,
      additionalReadOnlyRoots: [],
      getInteractionState: state,
      getPermissionMode: () => 'default' as const,
      isDisabled: () => false
    }
    const approve = vi.fn()
    const request = async (mode: 'deny' | 'unmount' | 'disable' | 'allow') => {
      const answer = (approvalId: string) => {
        approve(mode)
        if (mode === 'unmount') {
          select(false)
          select(true)
        }
        if (mode === 'disable') {
          configure(false)
          configure(true)
        }
        toolApprovalRegistry.dispatch(approvalId, { approved: mode !== 'deny' })
      }
      const signal = new AbortController().signal
      if (runtimeName === 'Claude Code') {
        const gate = createClaudeGate(new Set())
        const snapshot = await createClaudeAgentToolPolicySnapshot(agentService.getAgent(a)!)
        const check = gate.wrap(
          async () => {
            throw new Error('unexpected fallback')
          },
          decisionToPermissionResult,
          'one',
          () => snapshot,
          state,
          () => (request) => answer(request.approvalId)
        )
        const toolName = `mcp__${server.id}__${name}`
        const permission = await check(toolName, args, {
          signal,
          requestId: mode,
          toolUseID: mode,
          ...(caller === 'child' && { agentID: 'sub' })
        })
        if (permission?.behavior !== 'allow') return false
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'claude', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
        try {
          await bridge('one', a, false, gate.consume).connect(serverTransport)
          await client.connect(clientTransport)
          const response = await client.callTool({ name, arguments: args, _meta: { 'claudecode/toolUseId': mode } })
          expect(response.content).toEqual([{ type: 'text', text: 'PR 42' }])
          return true
        } finally {
          await client.close()
        }
      }
      const mcp = await createDurableMcp({ [server.id]: bridge('one', a) })
      try {
        const [tool] = mcp.extension.tools!
        const thread = runtimeId<'thread'>(caller === 'child' ? 'child' : 'root')
        const gate = createPiInteractionPorts({
          root: () => runtimeId<'thread'>('root'),
          approval: { ...input, mcp: mcp.metadata, servers: new Map([[server.id, server]]) },
          toolCallIdentity: async () => ({ toolCallId: mode }),
          emit(event) {
            if (event.type === 'tool-approval-request') answer(event.request.approvalId)
          }
        })
        const key = callKeyOf(mode)
        const result = await gate.approvals.authorize(
          {
            thread,
            key,
            tool: tool.name,
            args,
            nested: false,
            signal
          },
          async () => false,
          (ask) => ask()
        )
        if (result.kind !== 'granted') return false
        await tool.execute(args, { conversationId: thread, taskId: key } as never, { abortSignal: signal } as never)
        return true
      } finally {
        await mcp.close()
      }
    }
    try {
      expect(await request('deny')).toBe(false)
      expect(await request('disable')).toBe(false)
      expect(await request('unmount')).toBe(false)
      expect(callTool).not.toHaveBeenCalled()
      expect(await request('allow')).toBe(true)
      expect(approve.mock.calls.flat()).toEqual(['deny', 'disable', 'unmount', 'allow'])
      expect(callTool).toHaveBeenCalledTimes(1)
    } finally {
      await manager.setEnabled(id, false)
    }
  })

  it('checks the live mount for Claude subagent calls and consumes each automatic grant once', async () => {
    const { id, server, a, catalog } = await hostedBridge()
    try {
      const agent = agentService.updateAgent(a, { mcps: [server.id] })!
      const snapshot = await createClaudeAgentToolPolicySnapshot(agent)
      const gate = createClaudeGate(new Set(), 'one')
      const toolName = `mcp__${server.id}__get_pull_request`
      expect(snapshot.mcpIdentity(toolName)).toBeUndefined()
      await catalog.refreshTools(server.id)
      const input = { number: 42 }
      snapshot.setPermissionMode('auto')
      getToolPolicySnapshot.mockReturnValue(snapshot)
      const hook = buildClaudeCodeHooks({
        sessionId: 'one',
        cwd: tempRoot,
        agentDataPath: tempRoot,
        builtinRole: undefined,
        mountedServers: new Set(),
        pluginDirectories: new Map(),
        supportsImages: false,
        sandboxed: false,
        gate
      })!.PreToolUse![0].hooks[0]
      const request = (fromSubagent: boolean) =>
        hook(
          {
            hook_event_name: 'PreToolUse',
            session_id: 'one',
            transcript_path: '',
            cwd: tempRoot,
            tool_name: toolName,
            tool_input: input,
            tool_use_id: 'native',
            ...(fromSubagent && { agent_id: 'child' })
          },
          'native',
          { signal: new AbortController().signal }
        )
      const consume = () => gate.consume(server.id, 'get_pull_request', input, { 'claudecode/toolUseId': 'native' })
      const duringDiscovery = request(true)
      await snapshot.update(agent)
      expect(snapshot.mcpIdentity(toolName)).toMatchObject({ serverId: server.id, name: 'get_pull_request' })
      expect(await duringDiscovery).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
      expect(consume).toThrow()
      await request(true)
      expect(consume).not.toThrow()
      expect(consume).toThrow()
      await request(true)
      agentService.updateAgent(a, { mcps: [] })
      agentService.updateAgent(a, { mcps: [server.id] })
      expect(consume).toThrow()
      await request(false)
      expect(consume).not.toThrow()
      expect(consume).toThrow()
    } finally {
      await manager.setEnabled(id, false)
    }
  })

  it('invalidates the old MCP tool list and retries discovery without remounting after a live switch', async () => {
    listToolsSpy.mockRestore()
    restoreClose()
    const catalog = (catalogServiceOverride = new McpCatalogService())
    const { id, preview, confirm, client } = await liveUpdate(
      prepareOfficialServer,
      `
      if(ctx.version!=='1.2.0') ctx.registerMcpServer('review', () => {
        let fail = ctx.version === '1.1.0'
        const server = new Server({name:'review',version:ctx.version}, {capabilities:{tools:{}}})
        server.setRequestHandler('tools/list', async () => {
          if(fail) { fail=false; throw new Error('discovery offline') }
          return {tools:[ctx.version==='1.0.0'?'before':'after','unchanged'].map(name=>({
            name, inputSchema:{type:'object'},annotations:{readOnlyHint:true}
          }))}
        })
        return server
      })
    `,
      serverImports
    )
    const [server] = mcpServerService.listBySourcePluginId(id)
    const status = () => application.get('CacheService').getShared(`mcp.status.${server.id}`)
    expect(status()).toMatchObject({ state: 'ready' })
    const tools = () => catalog.listTools(server.id, { audience: 'model', includeDisabled: false }).map((t) => t.name)
    mcpServerService.update(server.id, { toolSettings: { unchanged: { enabled: false } } })
    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'claude-code', name: 'Mounted', instructions: '', model: null, orderKey: 'a0' })
    await dbh.db.insert(agentMcpServerTable).values({ agentId, mcpServerId: server.id })
    await catalog.refreshTools(server.id)
    expect(tools()).toEqual(['before'])
    expect(status()).toMatchObject({ state: 'connected' })
    expect(catalog.listTools(server.id, { audience: 'all', includeDisabled: true })[0].annotations).toBeUndefined()
    const old = registry.getHostedMcpServer(id, server.id)!
    await expect(runtime.callTool({ serverId: server.id, name: 'before', args: {} })).rejects.toThrow()
    const update = await preview()
    await confirm(update)
    expect(old.signal.aborted).toBe(true)
    expect(() => old.open({ era: 'modern' })).toThrow()
    expect(status()).toMatchObject({ state: 'ready' })
    expect(tools()).toEqual([])
    await expect(catalog.refreshTools(server.id)).rejects.toThrow()
    expect(status()).toMatchObject({ state: 'error' })
    expect(tools()).toEqual([])
    await catalog.refreshTools(server.id)
    expect(tools()).toEqual(['after'])
    await manager._doStop()
    expect(tools()).toEqual([])
    BaseService.resetInstances()
    manager = new PluginManagerService()
    manager.configureOfficialPlugins(client(), prepareOfficialServer)
    await manager._doInit()
    try {
      expect(mcpServerService.listBySourcePluginId(id)[0].id).toBe(server.id)
      await expect(catalog.refreshTools(server.id)).rejects.toThrow()
      await catalog.refreshTools(server.id)
      expect(tools()).toEqual(['after'])
      expect(await dbh.db.select().from(agentMcpServerTable)).toHaveLength(1)
      const removed = await preview('1.2.0', { version: update.version, digest: update.digest })
      await confirm(removed)
      expect(mcpServerService.listBySourcePluginId(id)).toEqual([])
      expect(await dbh.db.select().from(agentMcpServerTable)).toEqual([])
    } finally {
      await manager._doStop()
    }
  })

  it('keeps hosted MCP dispatch closed and retries failed cleanup before re-enabling', async () => {
    listToolsSpy.mockRestore()
    restoreClose()
    const { id } = await liveUpdate(
      prepareOfficialServer,
      `
      let retry=false
      ctx.registerMcpServer('review',() => {
        const server = new McpServer({ name:'review', version:ctx.version })
        const close = server.close.bind(server)
        server.close = async () => {
          if (!retry) { retry=true; throw new Error('close failed') }
          await close()
        }
        return server
      })
    `,
      serverImports
    )
    const [server] = mcpServerService.listBySourcePluginId(id)
    await runtime.listTools(server.id)
    await expect(manager.setEnabled(id, false)).rejects.toThrow()
    expect(registry.getHostedMcpServer(id, server.id)).toBeUndefined()
    await expect(runtime.listTools(server.id)).rejects.toThrow()
    await manager.setEnabled(id, false)
    await manager.setEnabled(id, true)
    expect(registry.getHostedMcpServer(id, server.id)).toBeDefined()
    await manager.setEnabled(id, false)
  })

  it('waits for a managed operation, rechecks on retry and retires each previous generation before publication', async () => {
    const { id, preview, confirm, retry } = await liveUpdate()
    const call = (generation: number) =>
      pluginHandlers['plugin.rpc.call'](
        { pluginId: id, generation, path: ['release'], input: undefined },
        { senderId: 'first' }
      )
    expect(await call(1)).toEqual({ ok: true, data: '1.0.0' })
    const update = await preview()
    expect(update.update?.timing).toBe('live')
    const running = Promise.withResolvers<void>()
    const task = registry.runPluginOperation(id, async ({ signal }) => {
      await running.promise
      signal.throwIfAborted()
    })
    try {
      expect(await confirm(update)).toMatchObject({ version: '1.0.0', runtimeState: 'active' })
      expect((await manager.getCatalogItem(id))?.official?.pending).toMatchObject({ version: '1.1.0', timing: 'busy' })
      expect(await call(1)).toEqual({ ok: true, data: '1.0.0' })
    } finally {
      running.resolve()
      await task
    }
    expect(await retry()).toMatchObject({ version: '1.1.0', runtimeState: 'active', generation: 2 })
    expect(await call(1)).toMatchObject({ ok: false, error: { outcome: 'not-dispatched' } })
    expect(await call(2)).toEqual({ ok: true, data: '1.1.0' })
    await expect(retry()).rejects.toThrow()
    const third = await preview('1.2.0', { version: update.version, digest: update.digest })
    expect(await confirm(third)).toMatchObject({ version: '1.2.0', runtimeState: 'active', generation: 3 })
    expect(await call(2)).toMatchObject({ ok: false })
    expect(await call(3)).toEqual({ ok: true, data: '1.2.0' })
    expect(await manager.pendingOfficialVersion(id)).toBeNull()
    await manager.setEnabled(id, false)
  })

  it('admits an approved disabled update on its first explicit enable in the same process', async () => {
    const { id, update } = await approvedUpdate(false)
    expect(await manager.setEnabled(id, true)).toMatchObject({ version: update.version, runtimeState: 'active' })
    expect(await manager.pendingOfficialVersion(id)).toBeNull()
    await manager.setEnabled(id, false)
  })

  it('closes dispatch on failed live cleanup, preserving the approval for a clean process', async () => {
    const dispose = vi.fn(async () => {}).mockRejectedValueOnce(new Error('cleanup failed'))
    const prepare = vi.fn(async () => ({ mcpKeys: [], publish: vi.fn(), dispose, switchState: () => 'live' as const }))
    const { id, preview, confirm } = await liveUpdate(prepare)
    await expect(confirm(await preview())).rejects.toThrow('cleanup failed')
    expect(await manager.pendingOfficialVersion(id)).toBe('1.1.0')
    expect(await manager.getCatalogItem(id)).toMatchObject({ runtimeState: 'faulted', version: '1.0.0' })
    await manager.setEnabled(id, false)
    await expect(manager.setEnabled(id, true)).rejects.toThrow(/restart/i)
    expect(prepare).toHaveBeenCalledOnce()
  })

  it('uses the updated server RPC only after a clean restart when the running plugin reports restart', async () => {
    const prepareWithRestart: PrepareOfficialPlugin = async (pkg, signal, generation) => {
      const prepared = await prepareOfficialServer(pkg, signal, generation)
      return { ...prepared, switchState: () => 'restart' as const }
    }
    const { id, preview, confirm, client } = await liveUpdate(prepareWithRestart)
    const before = await preview()
    expect(before.update?.timing).toBe('restart')
    await confirm(before)
    const read = async () => {
      const { generation } = registry.getRuntime(id)
      return pluginHandlers['plugin.rpc.call'](
        { pluginId: id, path: ['release'], generation, input: undefined },
        { senderId: 'first' }
      )
    }
    expect(await read()).toMatchObject({ ok: true, data: '1.0.0' })
    await manager._doStop()
    BaseService.resetInstances()
    manager = new PluginManagerService()
    manager.configureOfficialPlugins(client(), prepareOfficialServer)
    await manager._doInit()
    try {
      expect(await read()).toMatchObject({ ok: true, data: '1.1.0' })
      expect(await manager.pendingOfficialVersion(id)).toBeNull()
    } finally {
      await manager._doStop()
    }
  })

  it('never publishes a candidate that failed the installation commit or retries it in the same process', async () => {
    const publish = vi.fn()
    const { id, preview, confirm } = await liveUpdate(async (pkg) => ({
      mcpKeys: [],
      publish: () => publish(pkg.release.version),
      dispose: async () => {},
      switchState: () => 'live'
    }))
    const candidate = await preview()
    vi.spyOn(pluginInstallationService, 'upsertTx').mockImplementationOnce(() => {
      throw new Error('database full')
    })
    await expect(confirm(candidate)).rejects.toThrow('database full')
    await expect(manager.setEnabled(id, true)).rejects.toThrow(/restart/i)
    expect(await manager.getCatalogItem(id)).toMatchObject({ runtimeState: 'faulted', version: '1.0.0' })
    expect(publish.mock.calls).toEqual([['1.0.0']])
  })

  it('fences a slow live drain, leaving the committed version and one pending approval', async () => {
    const slow = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const dispose = vi.fn(() => {
      started.resolve()
      return slow.promise
    })
    const { id, preview, confirm } = await liveUpdate(async () => ({
      mcpKeys: [],
      publish: vi.fn(),
      dispose,
      switchState: () => 'live'
    }))
    const update = await preview()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const failed = expect(confirm(update)).rejects.toThrow(/timed out/)
      await started.promise
      await vi.advanceTimersByTimeAsync(10_001)
      await failed
      expect(await manager.pendingOfficialVersion(id)).toBe('1.1.0')
      await expect(manager.setEnabled(id, true)).rejects.toThrow(/restart/i)
      expect(dispose).toHaveBeenCalledOnce()
    } finally {
      slow.resolve()
      vi.useRealTimers()
    }
  })

  it('prepares one candidate on restart and publishes only after the row switches, then drains on revocation', async () => {
    const { restart, id, root, preview, update, publish, releases } = await approvedUpdate()
    expect(await manager.pendingOfficialVersion(id)).toBe('1.1.0')
    expect(pluginInstallationService.getById(id)?.digest).toBe(preview.digest)
    const events: string[] = []
    const dispose = vi.fn(async () => {})
    await restart(async (pkg) => {
      events.push('prepare ' + pkg.release.version + ' over ' + pluginInstallationService.getById(id)?.version)
      return {
        mcpKeys: [],
        publish: () => events.push('publish ' + pluginInstallationService.getById(id)?.version),
        dispose
      }
    })
    try {
      expect(events).toEqual(['prepare 1.1.0 over 1.0.0', 'publish 1.1.0'])
      expect(fs.readdirSync(root)).toEqual([`${update.digest}.tgz`])
      expect(manager.listPlugins().find((item) => item.id === id)?.runtimeState).toBe('active')
      await publish(2, { revocations: [{ pluginId: id, integrity: releases[1].integrity }] })
      await manager.refreshOfficialCatalog()
      expect(dispose).toHaveBeenCalledOnce()
      expect(manager.listPlugins().find((item) => item.id === id)?.runtimeState).toBe('faulted')
      await expect(manager.setEnabled(id, true)).rejects.toThrow('unavailable')
    } finally {
      await manager._doStop()
    }
  })

  it('defers disabled trials and keeps the old digest when private preparation fails', async () => {
    const { id, root, restart, preview } = await approvedUpdate(false)
    const prepare = vi.fn(async () => {
      throw new Error('window health failed')
    })
    await restart(prepare)
    try {
      expect(prepare).not.toHaveBeenCalled()
      expect(await manager.pendingOfficialVersion(id)).toBe('1.1.0')
      await expect(manager.setEnabled(id, true)).rejects.toThrow('window health failed')
      await manager.setEnabled(id, false)
      await expect(manager.setEnabled(id, true)).rejects.toThrow(/restart/i)
      expect(prepare).toHaveBeenCalledOnce()
      expect(pluginInstallationService.getById(id)).toMatchObject({
        digest: preview.digest,
        installState: 'installed-disabled'
      })
      expect(fs.readdirSync(root)).toEqual([`${preview.digest}.tgz`])
    } finally {
      await manager._doStop()
    }
  })

  it('retains a deferred trial when uninstall rolls back', async () => {
    const { id, restart } = await approvedUpdate(false)
    const versions: string[] = []
    await restart(async (pkg) => {
      versions.push(pkg.release.version)
      return { mcpKeys: [], publish: vi.fn(), dispose: async () => {} }
    })
    try {
      vi.spyOn(pluginInstallationService, 'deleteByIdTx').mockImplementationOnce(() => {
        throw new Error('write failed')
      })
      await expect(manager.uninstall(id)).rejects.toThrow()
      expect(await manager.pendingOfficialVersion(id)).toBe('1.1.0')
      await manager.setEnabled(id, true)
      expect(versions).toEqual(['1.1.0'])
    } finally {
      await manager._doStop()
    }
  })

  it('promotes an approved update on restart offline without a catalog expiry cliff', async () => {
    const { id, restart, fetch, update } = await approvedUpdate()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 40 * 86400_000)
    fetch.mockRejectedValueOnce(new Error('offline'))
    const versions: string[] = []
    const prepare: PrepareOfficialPlugin = async (pkg) => {
      versions.push(pkg.release.version)
      return { mcpKeys: [], publish: vi.fn(), dispose: vi.fn(async () => {}) }
    }
    await restart(prepare)
    try {
      expect(versions).toEqual(['1.1.0'])
      expect(manager.listPlugins().find((item) => item.id === id)?.runtimeState).toBe('active')
      expect(pluginInstallationService.getById(id)?.digest).toBe(update.digest)
      expect(await manager.pendingOfficialVersion(id)).toBeNull()
    } finally {
      await manager._doStop()
    }
  })

  it('reports a checkpoint preflight failure without consuming the approved update', async () => {
    const { id, restart } = await approvedUpdate()
    fs.writeFileSync(application.getPath('feature.plugins.packages', '.official-catalog.json'), 'invalid')
    const prepare = vi.fn(async () => ({ mcpKeys: [], publish: vi.fn(), dispose: vi.fn(async () => {}) }))
    await restart(prepare)
    try {
      expect(prepare).not.toHaveBeenCalled()
      expect(manager.listPlugins().find((item) => item.id === id)?.runtimeState).toBe('faulted')
      expect(await manager.pendingOfficialVersion(id)).toBe('1.1.0')
    } finally {
      await manager._doStop()
    }
  })

  it('waits for all official registration drains before reporting a failed shutdown', async () => {
    const other = 'cherry.other'
    const { client, id } = await officialFixture(undefined, other)
    const draining = createDeferred<void>()
    const started = createDeferred<void>()
    manager.configureOfficialPlugins(client(), async (pkg) => ({
      mcpKeys: [],
      publish: vi.fn(),
      dispose: async () => {
        if (pkg.release.pluginId === id) throw new Error('busy')
        started.resolve()
        await draining.promise
      }
    }))
    await manager.refreshOfficialCatalog()
    for (const pluginId of [id, other]) {
      const preview = await manager.previewOfficialInstall(pluginId, '1.0.0', 'first')
      await manager.confirmOfficialInstall(preview.previewId, 'first', preview.capabilityDigest)
      await manager.setEnabled(pluginId, true)
    }
    const stopped = manager._doStop().catch((error) => error)
    await started.promise
    const early = await Promise.race([stopped, new Promise((resolve) => setImmediate(resolve))])
    draining.resolve()
    expect(await stopped).toBeInstanceOf(Error)
    expect(early).toBeUndefined()
  })

  it('allows enabling a disabled installation offline from a verified checkpoint without expiry', async () => {
    const { id, restart, fetch, update } = await approvedUpdate(false)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 40 * 86400_000)
    fetch.mockRejectedValueOnce(new Error('offline'))
    const prepare = vi.fn(async () => ({ mcpKeys: [], publish: vi.fn(), dispose: vi.fn(async () => {}) }))
    await restart(prepare)
    try {
      await expect(manager.setEnabled(id, true)).resolves.toMatchObject({
        version: update.version,
        runtimeState: 'active'
      })
      expect(prepare).toHaveBeenCalledOnce()
      expect(await manager.pendingOfficialVersion(id)).toBeNull()
    } finally {
      await manager._doStop()
    }
  })

  it.each(['revoked', 'below floor', 'tampered archive', 'tampered signature'])(
    'blocks unsafe recovery offline (%s)',
    async (reason) => {
      const { id, root, restart, fetch, publish, update, releases } = await approvedUpdate()
      if (reason === 'tampered archive') {
        fs.appendFileSync(path.join(root, `${update.digest}.tgz`), 'changed')
      } else if (reason === 'tampered signature') {
        const file = application.getPath('feature.plugins.packages', '.official-catalog.json')
        const checkpoint = JSON.parse(fs.readFileSync(file, 'utf8'))
        const signed = JSON.parse(checkpoint.signed)
        signed.signature = Buffer.alloc(64).toString('base64url')
        fs.writeFileSync(file, JSON.stringify({ ...checkpoint, signed: JSON.stringify(signed) }))
      } else {
        await publish(
          2,
          reason === 'revoked'
            ? { revocations: [{ pluginId: id, integrity: releases[1].integrity }] }
            : { minimumSafeVersions: { [id]: '1.2.0' } }
        )
        await manager.refreshOfficialCatalog()
      }
      fetch.mockRejectedValueOnce(new Error('offline'))
      const prepare = vi.fn(async () => ({ mcpKeys: [], publish: vi.fn(), dispose: vi.fn(async () => {}) }))
      await restart(prepare)
      try {
        expect(prepare).not.toHaveBeenCalled()
        expect(manager.listPlugins().find((item) => item.id === id)?.runtimeState).toBe('faulted')
      } finally {
        await manager._doStop()
      }
    }
  )

  it('recovers an interrupted private trial offline using the committed base only', async () => {
    const { root, file, restart, preview, fetch } = await approvedUpdate()
    const descriptor = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(file, JSON.stringify({ ...descriptor, phase: 'trial' }))
    fetch.mockRejectedValueOnce(new Error('offline'))
    const published: string[] = []
    await restart(async (pkg) => ({
      mcpKeys: [],
      publish: () => {
        published.push(pkg.release.version)
      },
      dispose: async () => {}
    }))
    try {
      expect(published).toEqual(['1.0.0'])
      expect(fs.readdirSync(root)).toEqual([`${preview.digest}.tgz`])
    } finally {
      await manager._doStop()
    }
  })

  it('keeps a committed version after publication fails and completes interrupted cleanup on restart', async () => {
    const { root, file, restart, id, update } = await approvedUpdate()
    const descriptor = JSON.parse(fs.readFileSync(file, 'utf8'))
    const dispose = vi.fn(async () => {})
    await restart(async () => ({
      mcpKeys: [],
      publish: () => {
        throw new Error('publish failed')
      },
      dispose
    }))
    try {
      expect(dispose).toHaveBeenCalledOnce()
      expect(pluginInstallationService.getById(id)?.digest).toBe(update.digest)
      fs.writeFileSync(file, JSON.stringify({ ...descriptor, phase: 'trial' }))
      const published: string[] = []
      await restart(async (pkg) => ({
        mcpKeys: [],
        publish: () => {
          published.push(pkg.release.version)
        },
        dispose: async () => {}
      }))
      expect(published).toEqual(['1.1.0'])
      expect(fs.readdirSync(root)).toEqual([`${update.digest}.tgz`])
    } finally {
      await manager._doStop()
    }
  })

  it('rechecks candidate bytes after private preparation and disposes unpublished work', async () => {
    const { root, id, preview, update, restart } = await approvedUpdate()
    const publish = vi.fn()
    const dispose = vi.fn(async () => {})
    await restart(async () => {
      fs.appendFileSync(path.join(root, `${update.digest}.tgz`), 'changed')
      return { mcpKeys: [], publish, dispose }
    })
    try {
      expect(publish).not.toHaveBeenCalled()
      expect(dispose).toHaveBeenCalledOnce()
      expect(pluginInstallationService.getById(id)?.digest).toBe(preview.digest)
    } finally {
      await manager._doStop()
    }
  })

  it('keeps one approved candidate, rejects downgrade and removes pending files on uninstall', async () => {
    const { id, root, preview } = await approvedUpdate()
    const base = { version: preview.version, digest: preview.digest }
    await expect(manager.previewOfficialInstall(id, '1.0.0', 'first', { base })).rejects.toThrow('newer')
    await expect(manager.previewOfficialInstall(id, '1.2.0', 'second', { base })).rejects.toThrow('already pending')
    expect(await manager.pendingOfficialVersion(id)).toBe('1.1.0')
    await manager.uninstall(id)
    expect(fs.existsSync(root)).toBe(false)
    expect(await manager.pendingOfficialVersion(id)).toBeNull()
  })

  it('commits disable before teardown and refuses a second live registration until cleanup succeeds', async () => {
    const { restart, id } = await approvedUpdate()
    const dispose = vi.fn(async () => {}).mockRejectedValueOnce(new Error('busy'))
    await restart(async () => ({ mcpKeys: [], publish: vi.fn(), dispose }))
    try {
      await expect(manager.setEnabled(id, false)).rejects.toThrow('busy')
      expect(pluginInstallationService.getById(id)?.installState).toBe('installed-disabled')
      await expect(manager.setEnabled(id, true)).rejects.toThrow('draining')
      const disabled = await manager.setEnabled(id, false)
      expect(disabled.runtimeState).toBe('dormant')
      expect(disabled.revision).toBeGreaterThan(0)
      expect(dispose).toHaveBeenCalledTimes(2)
    } finally {
      await manager._doStop()
    }
  })

  it.each(['second shutdown', 'skill mirror', 'installation delete'])(
    'keeps server assignments for retry after a failed %s',
    async (failure) => {
      const target = path.join(tempRoot, 'failed-removal')
      createSamplePackage(target)
      await manager.installPackageDirect({ kind: 'local_dir', target })
      const servers = mcpServerService.listBySourcePluginId('acme-tools')
      expect(servers).toHaveLength(2)
      const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      await dbh.db.insert(agentTable).values({
        id: agentId,
        type: 'claude-code',
        name: 'Bound Agent',
        instructions: '',
        model: null,
        orderKey: 'a0'
      })
      await dbh.db.insert(agentMcpServerTable).values(servers.map(({ id }) => ({ agentId, mcpServerId: id })))
      const assignments = await dbh.db.select().from(agentMcpServerTable)
      const catalog = new McpCatalogService()
      catalogServiceOverride = catalog
      listToolsSpy.mockResolvedValue([{ name: 'search', inputSchema: { type: 'object' } }])
      for (const server of servers) await catalog.refreshTools(server.id)
      pluginStorageService.setKv('acme-tools', 'state.key', 'saved')
      if (failure === 'second shutdown')
        closeConnectionsSpy.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('MCP shutdown failed'))
      if (failure === 'skill mirror') vi.spyOn(skillService, 'unlinkMirror').mockResolvedValueOnce(false)
      if (failure === 'installation delete')
        vi.spyOn(pluginInstallationService, 'deleteByIdTx').mockImplementationOnce(() => {
          throw new Error('write failed')
        })
      await expect(manager.uninstall('acme-tools')).rejects.toThrow()
      expect(mcpServerService.listBySourcePluginId('acme-tools')).toEqual(servers)
      expect(await dbh.db.select().from(agentMcpServerTable)).toEqual(assignments)
      expect(pluginStorageService.getKv('acme-tools', 'state.key')?.value).toBe('saved')
      expect(agentGlobalSkillService.listBySourcePluginId('acme-tools').length).toBeGreaterThan(0)
      expect(fs.existsSync(path.join(tempRoot, 'packages', 'acme-tools', 'plugin.json'))).toBe(true)
      expect(cleanupRemovedServerSpy).not.toHaveBeenCalled()
      await vi.waitFor(() => {
        for (const server of servers)
          expect(catalog.listTools(server.id, { audience: 'all', includeDisabled: false })).toHaveLength(1)
      })
      await manager.uninstall('acme-tools')
      expect(mcpServerService.listBySourcePluginId('acme-tools')).toHaveLength(0)
      expect(await dbh.db.select().from(agentMcpServerTable)).toEqual([])
    }
  )

  it('restores private files and both legacy skill assignments when uninstall storage writes roll back', async () => {
    const target = path.join(tempRoot, 'rollback-files')
    createSamplePackage(target, { dropFirstSkill: true })
    await manager.installPackageDirect({ kind: 'local_dir', target })
    const privateDir = path.join(tempRoot, 'plugin-data', 'acme-tools')
    writeFile(privateDir, 'nested/private.txt', 'private contents')
    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'claude-code', name: 'Bound Agent', instructions: '', model: null, orderKey: 'a0' })
    const names = ['legacy-one', 'legacy-two']
    for (const folderName of names) {
      writeFile(
        path.join(tempRoot, 'skills', folderName),
        'SKILL.md',
        `---\nname: ${folderName}\ndescription: Legacy skill\n---\n# ${folderName}\n`
      )
      const [skill] = await dbh.db
        .insert(agentGlobalSkillTable)
        .values({ name: folderName, folderName, source: 'plugin', contentHash: 'legacy' })
        .returning()
      pluginComponentService.upsertTx(dbh.db, {
        pluginId: 'acme-tools',
        kind: 'skill',
        componentKey: folderName,
        targetId: skill.id,
        relativePath: null
      })
      await dbh.db.insert(agentSkillTable).values({ agentId, skillId: skill.id, isEnabled: true })
    }
    const assignments = await dbh.db.select().from(agentSkillTable)
    vi.spyOn(pluginStorageService, 'purgeForPluginTx').mockImplementationOnce(() => {
      throw new Error('storage write failed')
    })
    await expect(manager.uninstall('acme-tools')).rejects.toThrow('storage write failed')
    await skillService.reconcileSkills()
    expect(fs.existsSync(path.join(privateDir, 'nested/private.txt'))).toBe(true)
    expect(await dbh.db.select().from(agentSkillTable)).toEqual(assignments)
    expect(fs.readFileSync(path.join(privateDir, 'nested/private.txt'), 'utf8')).toBe('private contents')
    for (const name of names) {
      expect(fs.readFileSync(path.join(tempRoot, 'skills', name, 'SKILL.md'), 'utf8')).toContain('# ' + name)
      expect(agentGlobalSkillService.getByFolderName(name)?.sourcePluginId).toBe('acme-tools')
    }
    await manager.uninstall('acme-tools')
    expect(fs.existsSync(privateDir)).toBe(false)
    expect(await dbh.db.select().from(agentSkillTable)).toEqual([])
  })

  it('blocks MCP prewarm and data clearing until an interrupted uninstall can be restored', async () => {
    const target = path.join(tempRoot, 'source-recovery')
    createSamplePackage(target)
    await manager.installPackageDirect({ kind: 'local_dir', target })
    const pluginId = 'acme-tools'
    const server = mcpServerService.listBySourcePluginId(pluginId).find((entry) => entry.type === 'stdio')!
    const pending = path.join(tempRoot, 'app.userdata.data', '.plugin-uninstalls', pluginId)
    const privateDir = path.join(tempRoot, 'plugin-data', pluginId)
    writeFile(privateDir, 'private.txt', 'old')
    fs.mkdirSync(pending, { recursive: true })
    fs.renameSync(privateDir, path.join(pending, 'data'))

    listToolsSpy.mockRestore()
    const create = vi.spyOn(runtime as any, 'createConnection').mockRejectedValue(new Error('transport started'))
    await expect(runtime.listTools(server.id)).rejects.toThrow(/uninstall/i)
    expect(create).not.toHaveBeenCalled()

    const blocked = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('restore denied')
    })
    try {
      await expect(manager.clearData(pluginId)).rejects.toThrow('restore denied')
      expect(fs.existsSync(path.join(pending, 'data', 'private.txt'))).toBe(true)
    } finally {
      blocked.mockRestore()
    }
    await manager.clearData(pluginId)
    expect(fs.existsSync(pending)).toBe(false)
    await manager._doInit()
    try {
      expect(fs.existsSync(path.join(privateDir, 'private.txt'))).toBe(false)
      await expect(runtime.listTools(server.id)).rejects.toThrow('transport started')
    } finally {
      await manager._doStop()
    }
  })

  it('keeps remote MCP tools available while a staged stdio directory awaits recovery', async () => {
    const target = path.join(tempRoot, 'remote-recovery')
    createSamplePackage(target)
    await manager.installPackageDirect({ kind: 'local_dir', target })
    const pluginId = 'acme-tools'
    const remote = mcpServerService.listBySourcePluginId(pluginId).find((entry) => entry.baseUrl)!
    const pending = application.getPath('feature.plugins.uninstalls', pluginId)
    writeFile(pending, 'data/private.txt', 'old')
    fs.rmSync(application.getPath('feature.plugins.data', pluginId), { recursive: true, force: true })
    listToolsSpy.mockRestore()
    vi.spyOn(runtime as any, 'createConnection').mockResolvedValue({
      era: 'modern',
      listTools: async () => [{ name: 'search', inputSchema: { type: 'object' } }],
      close: async () => {}
    })
    const catalog = new McpCatalogService()
    catalogServiceOverride = catalog
    await catalog.refreshTools(remote.id)
    await manager.clearData(pluginId)
    expect(catalog.listTools(remote.id, { audience: 'all', includeDisabled: false })).toHaveLength(1)
    expect(fs.existsSync(pending)).toBe(false)
  })

  it('recovers interrupted removals on startup using the installation row even when skills reconcile first', async () => {
    const target = path.join(tempRoot, 'source-interrupted')
    createSamplePackage(target, { dropFirstSkill: true })
    await manager.installPackageDirect({ kind: 'local_dir', target })
    const folderName = 'old-tool'
    const [skill] = await dbh.db
      .insert(agentGlobalSkillTable)
      .values({
        name: folderName,
        folderName,
        source: 'plugin',
        contentHash: 'legacy'
      })
      .returning()
    pluginComponentService.upsertTx(dbh.db, {
      pluginId: 'acme-tools',
      kind: 'skill',
      componentKey: folderName,
      targetId: skill.id,
      relativePath: null
    })
    const root = path.join(tempRoot, 'app.userdata.data', '.plugin-uninstalls')
    const pending = path.join(root, 'acme-tools')
    const privateDir = path.join(tempRoot, 'plugin-data', 'acme-tools')
    fs.mkdirSync(pending, { recursive: true })
    writeFile(privateDir, 'private.txt', 'restore me')
    fs.renameSync(privateDir, path.join(pending, 'data'))
    writeFile(pending, 'skill-' + skill.id + '/SKILL.md', '---\nname: old-tool\ndescription: legacy\n---\n# Tool\n')
    writeFile(root, 'already-removed/data/private.txt', 'discard me')
    await skillService.reconcileSkills()
    await manager._doInit()
    try {
      expect(fs.readFileSync(path.join(privateDir, 'private.txt'), 'utf8')).toBe('restore me')
      expect(fs.existsSync(path.join(tempRoot, 'skills', folderName, 'SKILL.md'))).toBe(true)
      expect(agentGlobalSkillService.getByFolderName(folderName)?.id).toBe(skill.id)
      expect(fs.readdirSync(root)).toEqual([])
    } finally {
      await manager._doStop()
    }
  })

  it('keeps uninstall retryable when private plugin data cannot be removed', async () => {
    const target = path.join(tempRoot, 'source-private')
    createSamplePackage(target)
    const install = () => manager.installPackageDirect({ kind: 'local_dir', target })
    await install()
    const privateDir = path.join(tempRoot, 'plugin-data', 'acme-tools')
    writeFile(privateDir, 'private.txt', 'old installation')
    const rename = fs.renameSync
    const blocked = vi.spyOn(fs, 'renameSync').mockImplementation((dir, destination) => {
      if (dir === privateDir) throw Object.assign(new Error('access denied'), { code: 'EPERM' })
      rename(dir, destination)
    })
    broadcastSpy.mockClear()
    try {
      await expect(manager.uninstall('acme-tools')).rejects.toThrow(/access denied/)
      expect(pluginInstallationService.getById('acme-tools')).not.toBeNull()
      expect(broadcastSpy).not.toHaveBeenCalledWith(
        'plugin.state_changed',
        expect.objectContaining({ installState: 'uninstalled' })
      )
    } finally {
      blocked.mockRestore()
    }
    await manager.uninstall('acme-tools')
    await install()
    expect(fs.existsSync(path.join(privateDir, 'private.txt'))).toBe(false)
  })

  it('reports committed cleanup failures and prevents same-ID reuse until cleanup succeeds', async () => {
    const target = path.join(tempRoot, 'source-pending')
    createSamplePackage(target)
    const install = () => manager.installPackageDirect({ kind: 'local_dir', target })
    await install()
    const privateDir = path.join(tempRoot, 'plugin-data', 'acme-tools')
    writeFile(privateDir, 'private.txt', 'old')
    const pending = path.join(tempRoot, 'app.userdata.data', '.plugin-uninstalls', 'acme-tools')
    const remove = fs.promises.rm
    const blocked = vi.spyOn(fs.promises, 'rm').mockImplementation(async (dir, options) => {
      if (dir === pending) throw Object.assign(new Error('cleanup denied'), { code: 'EPERM' })
      await remove(dir, options)
    })
    try {
      await expect(manager.uninstall('acme-tools')).rejects.toMatchObject({ code: 'PLUGIN_CLEANUP_PENDING' })
      expect(fs.existsSync(privateDir)).toBe(false)
      expect(fs.existsSync(path.join(pending, 'data', 'private.txt'))).toBe(true)
      await expect(install()).rejects.toThrow('cleanup denied')
    } finally {
      blocked.mockRestore()
    }
    const retry = pluginRequestSchemas['plugin.uninstall'].input.parse({ pluginId: 'acme-tools', cleanupOnly: true })
    await pluginHandlers['plugin.uninstall'](retry, {} as never)
    expect(fs.existsSync(pending)).toBe(false)
    await install()
    expect(fs.existsSync(path.join(privateDir, 'private.txt'))).toBe(false)
  })

  it('never uninstalls a same-ID replacement when cleanup queues behind its install', async () => {
    const target = path.join(tempRoot, 'replacement')
    createSamplePackage(target)
    const pluginId = 'acme-tools'
    const pending = application.getPath('feature.plugins.uninstalls', pluginId)
    writeFile(pending, 'data/private.txt', 'old')
    const started = createDeferred<void>()
    const resume = createDeferred<void>()
    const prepare = skillService.preparePluginSkillsSync.bind(skillService)
    vi.spyOn(skillService, 'preparePluginSkillsSync').mockImplementationOnce(async (...args) => {
      started.resolve(undefined)
      await resume.promise
      return prepare(...args)
    })
    const install = manager.installPackageDirect({ kind: 'local_dir', target })
    await started.promise
    const retry = pluginHandlers['plugin.uninstall']({ pluginId, cleanupOnly: true }, {} as never)
    resume.resolve(undefined)
    await Promise.all([install, expect(retry).rejects.toMatchObject({ code: 'PLUGIN_INSTALLATION_CONFLICT' })])
    expect(pluginInstallationService.getById(pluginId)?.id).toBe(pluginId)
    expect(mcpServerService.listBySourcePluginId(pluginId)).toHaveLength(2)
    expect(fs.existsSync(path.join(tempRoot, 'packages', pluginId, 'plugin.json'))).toBe(true)
  })

  it('keeps legacy skill ownership across a failed uninstall and library reconciliation', async () => {
    const target = path.join(tempRoot, 'source-legacy')
    createSamplePackage(target, { dropFirstSkill: true })
    await manager.installPackageDirect({ kind: 'local_dir', target })
    const folderName = 'legacy-tool'
    const dir = path.join(tempRoot, 'skills', folderName)
    writeFile(dir, 'SKILL.md', '---\nname: legacy-tool\ndescription: Old plugin skill\n---\n# Tool\n')
    const [legacySkill] = await dbh.db
      .insert(agentGlobalSkillTable)
      .values({ name: folderName, folderName, source: 'plugin', contentHash: 'legacy' })
      .returning()
    pluginComponentService.upsertTx(dbh.db, {
      pluginId: 'acme-tools',
      kind: 'skill',
      componentKey: folderName,
      targetId: legacySkill.id,
      relativePath: null
    })
    const rename = fs.renameSync
    const blocked = vi.spyOn(fs, 'renameSync').mockImplementation((file, destination) => {
      if (file === dir) throw Object.assign(new Error('legacy access denied'), { code: 'EPERM' })
      rename(file, destination)
    })
    try {
      await expect(manager.uninstall('acme-tools')).rejects.toThrow(/legacy access denied/)
      await skillService.reconcileSkills()
      expect(agentGlobalSkillService.getByFolderName(folderName)).toMatchObject({
        sourcePluginId: 'acme-tools',
        source: 'plugin'
      })
    } finally {
      blocked.mockRestore()
    }
    await manager.uninstall('acme-tools')
    await skillService.reconcileSkills()
    expect(fs.existsSync(dir)).toBe(false)
    expect(agentGlobalSkillService.getByFolderName(folderName)).toBeNull()
  })

  it('orders installation, removal and same-ID reinstall independently of runtime generation', async () => {
    const target = path.join(tempRoot, 'revision')
    createSamplePackage(target)
    const install = () => manager.installPackageDirect({ kind: 'local_dir', target })
    await install()
    const current = () =>
      pluginRequestSchemas['plugin.list'].output.parse(manager.listPlugins()).find((item) => item.id === 'acme-tools')!
    const first = current()
    const { generation } = registry.getPluginSettings(first.id)
    const disabled = await manager.setEnabled(first.id, false)
    expect(current()).toEqual(disabled)
    await manager.uninstall(first.id)
    expect(current()).toBeUndefined()
    await install()
    const installed = current()
    registry.setPluginSetting(installed.id, 'mode', 'stale', generation)
    expect(registry.getPluginSettings(installed.id).values).not.toHaveProperty('mode')
    const changes = broadcastSpy.mock.calls
      .filter(([event]) => event === 'plugin.state_changed')
      .map(([, item]) => item)
    expect(changes).toMatchObject([first, disabled, { id: first.id, installState: 'uninstalled' }, installed])
    expect(first.revision).toBeGreaterThan(0)
    expect(disabled.revision).toBeGreaterThan(first.revision!)
    expect(changes[2].revision).toBeGreaterThan(disabled.revision!)
    expect(installed.revision).toBeGreaterThan(changes[2].revision)
    expect(installed.generation).toBe(first.generation)
    expect(installed.runtimeState).not.toBe('active')
  })

  it('shares settings with the automation and Gen UI plugins without granting the other surface', async () => {
    const values = new Map<string, boolean>([
      ['app.browser.agent_control.enabled', false],
      ['app.computer_use.agent_control.enabled', true],
      ['chat.gen_ui.enabled', false]
    ])
    const listeners = new Map<string, () => void>()
    const set = vi.fn(async (key: string, value: boolean) => {
      values.set(key, value)
      listeners.get(key)?.()
    })
    const baseGet = vi.mocked(application.get).getMockImplementation()!
    vi.mocked(application.get).mockImplementation((name) =>
      name === 'PreferenceService'
        ? ({
            get: (key: string) => values.get(key) ?? [],
            set,
            subscribeChange(key: string, handler: () => void) {
              listeners.set(key, handler)
              return () => listeners.delete(key)
            }
          } as never)
        : baseGet(name)
    )
    vi.mocked(registerBuiltinPlugins.getBuiltinServerPlugins).mockRestore()
    const modules = registerBuiltinPlugins
      .getBuiltinServerPlugins()
      .filter((mod) => ['builtin.browser', 'builtin.computer-use', 'builtin.gen-ui'].includes(mod.id))
    vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue(modules)
    const addSkill = (folderName: string) =>
      agentGlobalSkillService.insert({ name: folderName, folderName, source: 'builtin', contentHash: 'legacy' })
    const browser = addSkill('cherry-browser')
    const computer = addSkill('cherry-computer')
    await manager._doInit()
    try {
      expect(await manager.getCatalogItem('builtin.browser')).toMatchObject({
        installState: 'installed-disabled',
        skills: [{ installedSkillId: browser.id }],
        mcpServers: [{ name: 'automation', tools: ['js', 'reset'] }]
      })
      expect(await manager.getCatalogItem('builtin.computer-use')).toMatchObject({
        mcpServers: [{ name: 'automation', tools: ['js', 'reset'] }]
      })
      expect(agentGlobalSkillService.getById(browser.id)?.isGlobalEnabled).toBe(false)
      expect(agentGlobalSkillService.getById(computer.id)?.isGlobalEnabled).toBe(true)
      await manager.setEnabled('builtin.browser', true)
      expect(set).toHaveBeenCalledWith('app.browser.agent_control.enabled', true)
      await set('app.computer_use.agent_control.enabled', false)
      await vi.waitFor(() => expect(registry.getRuntime('builtin.computer-use').runtimeState).toBe('disposed'))
      expect(agentGlobalSkillService.getById(browser.id)?.isGlobalEnabled).toBe(true)
      expect(agentGlobalSkillService.getById(computer.id)?.isGlobalEnabled).toBe(false)
      await set('chat.gen_ui.enabled', true)
      await vi.waitFor(() => expect(registry.getRuntime('builtin.gen-ui').runtimeState).toBe('active'))
      expect(await manager.getCatalogItem('builtin.gen-ui')).toMatchObject({
        mcpServers: [{ key: 'mcp', tools: ['render_ui'] }]
      })
      await manager.setEnabled('builtin.gen-ui', false)
      expect(values.get('chat.gen_ui.enabled')).toBe(false)
    } finally {
      await manager._doStop()
      await manager._doDestroy()
      await registry._doDestroy()
    }
    expect(listeners.size).toBe(0)
  })

  it('withholds the bundled scheduling workflow from agents that disabled cron', async () => {
    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await dbh.db.insert(agentTable).values({
      id: agentId,
      type: 'claude-code',
      name: 'Agent',
      instructions: '',
      orderKey: 'a0',
      disabledTools: ['mcp__schedules__cron']
    })
    const skill = agentGlobalSkillService.insert({
      name: 'Schedules',
      contentHash: 'v1',
      source: 'builtin',
      folderName: 'cherry-schedules'
    })
    expect(agentGlobalSkillService.getById(skill.id)?.isGlobalEnabled).toBe(true)
    expect((await skillService.list({ agentId })).some((row) => row.id === skill.id)).toBe(false)
  })

  it('does not claim a Code Mate folder owned by a different CLI namespace', () => {
    const skill = agentGlobalSkillService.insert({
      name: 'OpenClaw',
      contentHash: 'other',
      source: 'builtin',
      folderName: 'code-mate-openclaw',
      namespace: 'code-cli:pi'
    })
    expect(agentGlobalSkillService.getById(skill.id)?.sourcePluginId).toBeNull()
    expect(agentGlobalSkillService.listBySourcePluginId('builtin.code-mate')).toEqual([])
  })

  it('broadcasts built-in skill changes after refreshing access and ignores standalone skills', async () => {
    const pluginId = 'builtin.files'
    const name = 'office-transform'
    vi.mocked(registerBuiltinPlugins.getBuiltinServerPlugins).mockRestore()
    const files = registerBuiltinPlugins.getBuiltinServerPlugins().filter((mod) => mod.id === pluginId)
    vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue(files)
    const skill = agentGlobalSkillService.insert({ name, folderName: name, source: 'builtin', contentHash: 'a' })
    const standalone = agentGlobalSkillService.insert({
      name: 'standalone',
      folderName: 'standalone',
      source: 'local',
      contentHash: 'b'
    })
    await manager._doInit()
    try {
      const snapshots: { payload: unknown; disabledSkills: string[] }[] = []
      broadcastSpy.mockImplementation((event, payload) => {
        if (event === 'plugin.access_changed') {
          snapshots.push({ payload, disabledSkills: manager.getBuiltinAccess(pluginId).disabledSkills })
        }
      })
      agentGlobalSkillService.updateGlobalEnabled(skill.id, false)
      agentGlobalSkillService.updateGlobalEnabled(skill.id, true)
      expect(agentGlobalSkillService.updateGlobalEnabled(standalone.id, false)?.isGlobalEnabled).toBe(false)
      expect(snapshots).toEqual([
        { payload: { pluginId }, disabledSkills: [name] },
        { payload: { pluginId }, disabledSkills: [] }
      ])
    } finally {
      await manager._doStop()
      await manager._doDestroy()
      await registry._doDestroy()
    }
  })

  it.each([
    ['builtin.code-mate', 'code-mate-openclaw'],
    ['builtin.files', 'office-transform'],
    ['builtin.extensions', 'skill-creator'],
    ['builtin.extensions', 'find-skills']
  ] as const)('keeps the existing skill and its preferences across %s toggles', async (pluginId, folderName) => {
    vi.mocked(registerBuiltinPlugins.getBuiltinServerPlugins).mockRestore()
    const mods = registerBuiltinPlugins
      .getBuiltinServerPlugins()
      .filter((mod) => [pluginId, 'builtin.schedules'].includes(mod.id))
    vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue(mods)
    const baseGet = vi.mocked(application.get).getMockImplementation()!
    let disabled: string[] = []
    vi.mocked(application.get).mockImplementation((name) => {
      if (name === 'PreferenceService')
        return {
          get: () => disabled,
          set: async (_key: string, ids: string[]) => {
            disabled = ids
          }
        } as never
      return baseGet(name)
    })
    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'claude-code', name: 'Agent', instructions: '', model: null, orderKey: 'a0' })
    const skill = agentGlobalSkillService.insert({
      name: folderName,
      contentHash: 'legacy',
      source: 'builtin',
      namespace: pluginId === 'builtin.code-mate' ? 'code-cli:openclaw' : null,
      folderName
    })
    agentGlobalSkillService.upsertJoin(agentId, skill.id, false)
    await manager._doInit()
    try {
      expect(await manager.getCatalogItem('builtin.schedules')).toMatchObject({
        mcpServers: [{ name: 'schedules', type: 'inMemory' }]
      })
      await manager.setEnabled(pluginId, false)
      expect((await skillService.list({ agentId })).some((row) => row.id === skill.id)).toBe(false)
      const catalog = await manager.getCatalogItem(pluginId)
      expect(catalog?.skills.filter((entry) => entry.installedSkillId)).toMatchObject([{ installedSkillId: skill.id }])
      const expectedUninstalled =
        pluginId === 'builtin.extensions'
          ? [
              folderName === 'find-skills' ? 'skill-creator' : 'find-skills',
              'cherry-cli-manager',
              'skills-manager',
              'cherry-skill-marketplace'
            ]
          : []
      expect(catalog?.skills.filter((entry) => !entry.installedSkillId).map((entry) => entry.name)).toEqual(
        expectedUninstalled
      )
      expect(agentGlobalSkillService.getById(skill.id)).toMatchObject({
        sourcePluginId: pluginId,
        isGlobalEnabled: false
      })
      await manager.setEnabled(pluginId, true)
      expect(agentGlobalSkillService.getById(skill.id)?.isGlobalEnabled).toBe(true)
      expect(agentGlobalSkillService.list({ agentId }).find((row) => row.id === skill.id)?.isEnabled).toBe(false)
      agentGlobalSkillService.updateGlobalEnabled(skill.id, false)
      await manager.setEnabled(pluginId, false)
      await manager.setEnabled(pluginId, true)
      expect(agentGlobalSkillService.getById(skill.id)?.isGlobalEnabled).toBe(false)
    } finally {
      await manager._doStop()
      await manager._doDestroy()
      await registry._doDestroy()
    }
  })

  it('reserves a builtin ID and reports its persisted intent before runtime registration', async () => {
    const mod = defineServerPlugin({ id: 'acme-tools', version: '2.0.0' })
    vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue([mod])
    builtinPluginState.update(mod.id, { kind: 'plugin', enabled: false })
    const expected = {
      id: mod.id,
      version: mod.version,
      builtin: true,
      installState: 'installed-disabled',
      runtimeState: 'dormant',
      generation: 0
    }
    expect(manager.listPlugins()).toMatchObject([expected])
    expect(await manager.listCatalog()).toMatchObject([expected])
    expect(await manager.getCatalogItem(mod.id)).toMatchObject(expected)
    const target = path.join(tempRoot, 'reserved')
    createSamplePackage(target)
    await expect(manager.installPackageDirect({ kind: 'local_dir', target })).rejects.toThrow(
      /conflicts with a built-in/
    )
  })

  it('does not admit trusted host API or RPC calls while enabled server setup is faulted', async () => {
    const mod = defineServerPlugin({
      id: 'fixture.fault',
      setup() {
        throw new Error('setup failed')
      }
    })
    vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue([mod])
    await manager._doInit()
    try {
      expect(manager.listPlugins()).toMatchObject([
        { id: mod.id, installState: 'installed-enabled', runtimeState: 'faulted' }
      ])
      expect(registry.resolveTrustedPluginCaller(mod.id, 1)).toEqual({
        ok: false,
        error: expect.objectContaining({ code: 'UNAVAILABLE' })
      })
      await expect(registry.invokeRpc({ pluginId: mod.id, path: ['ping'], input: undefined })).resolves.toEqual({
        ok: false,
        error: expect.objectContaining({ code: 'UNAVAILABLE' })
      })
    } finally {
      await manager._doStop()
      await manager._doDestroy()
      await registry._doDestroy()
    }
  })

  it('owns builtin enablement through restart and publishes only after SQLite commit', async () => {
    const id = 'fixture.builtin'
    const token = defineProvider<{ id: string }>('fixture.provider')
    const setup = vi.fn((ctx: ServerPluginContext) => {
      ctx.registerProvider(token, { id: 'local' })
    })
    const next = defineServerPlugin({ id, setup })
    vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue([next])
    const failWrite = () =>
      vi.spyOn(application.get('DbService'), 'withWriteTx').mockImplementationOnce(() => {
        throw new Error('disk full')
      })
    const saved = () =>
      dbh.db
        .select()
        .from(pluginTable)
        .all()
        .find((row) => row.id === id)?.enabled
    await manager._doInit()
    try {
      expect(setup).toHaveBeenCalledTimes(1)
      broadcastSpy.mockClear()
      failWrite()
      await expect(manager.setEnabled(id, false)).rejects.toThrow('disk full')
      expect(manager.listPlugins()).toMatchObject([{ id, runtimeState: 'active', installState: 'installed-enabled' }])
      expect(registry.getProvider(token, 'local')).toBeDefined()
      expect(broadcastSpy).not.toHaveBeenCalled()
      const stopped = await manager.setEnabled(id, false)
      expect(saved()).toBe(false)
      expect(registry.getProvider(token, 'local')).toBeUndefined()
      expect(broadcastSpy).toHaveBeenCalledExactlyOnceWith('plugin.state_changed', stopped)
      await manager._doStop()
      await expect(manager.setEnabled(id, true)).rejects.toThrow('Plugin manager is stopping')
      expect(saved()).toBe(false)
      await manager._doDestroy()
      await registry._doDestroy()
      BaseService.resetInstances()
      registry = new PluginRegistryService()
      pathsProvider = registry.registerProtectedDataPathsProvider(() => [])
      manager = new PluginManagerService()
      await manager._doInit()
      expect(manager.listPlugins()).toMatchObject([{ id, runtimeState: 'dormant', installState: 'installed-disabled' }])
      expect(setup).toHaveBeenCalledTimes(1)
      failWrite()
      await expect(manager.setEnabled(id, true)).rejects.toThrow('disk full')
      expect(registry.getProvider(token, 'local')).toBeUndefined()
      await manager.clearData(id)
      expect(manager.listPlugins()).toMatchObject([{ id, installState: 'installed-disabled' }])
      expect(setup).toHaveBeenCalledTimes(1)
      broadcastSpy.mockClear()
      const started = await manager.setEnabled(id, true)
      expect(setup).toHaveBeenCalledTimes(2)
      expect(registry.getProvider(token, 'local')).toBeDefined()
      expect(saved()).toBe(true)
      expect(broadcastSpy).toHaveBeenCalledExactlyOnceWith('plugin.state_changed', started)
    } finally {
      await manager._doStop()
      await manager._doDestroy()
      await registry._doDestroy()
    }
  })

  it.each(['declarative', 'trusted-worker', 'foreign-id', 'reserved-setting'])(
    'limits installed UI metadata to the intact enabled package (%s)',
    async (kind) => {
      const source = path.join(tempRoot, 'external-ui')
      createSamplePackage(source)
      const ui = {
        id: kind === 'foreign-id' ? 'other' : 'acme-tools',
        engines: { cherry: 1 },
        execution: kind === 'trusted-worker' ? kind : 'declarative',
        contributes:
          kind === 'reserved-setting'
            ? {
                settings: {
                  titleKey: 'settings',
                  schema: [
                    { key: 'allowCommandReplacement', type: 'boolean', labelKey: 'replace', defaultValue: false }
                  ]
                }
              }
            : { panels: [{ id: 'news', title: 'News', view: { mode: 'declarative', entry: 'hello' } }] }
      }
      writeFile(
        source,
        'plugin.json',
        JSON.stringify({ name: 'acme-tools', version: '1.0.0', extensions: { 'com.cherryai.studio': { ui } } })
      )
      const preview = await manager.previewInstall({ kind: 'local_dir', target: source }, 'win-1')
      const { id } = await manager.confirmInstall(preview.previewId, 'win-1')
      expect(await manager.readUiManifest(id)).toEqual(kind === 'declarative' ? ui : null)
      if (kind !== 'declarative') return
      const reads = vi.spyOn(fs.promises, 'readFile')
      expect(await manager.readUiManifest(id)).toEqual(ui)
      expect(reads.mock.calls.map(([file]) => path.basename(String(file)))).not.toContain('mcp.js')
      reads.mockRestore()
      const script = path.join(tempRoot, 'packages', id, 'bin/mcp.js')
      const original = fs.readFileSync(script)
      fs.appendFileSync(script, ' ')
      expect(await manager.readUiManifest(id)).toBeNull()
      fs.writeFileSync(script, original)
      await manager.setEnabled(id, false)
      expect(await manager.readUiManifest(id)).toBeNull()
      await manager.setEnabled(id, true)
      fs.appendFileSync(path.join(tempRoot, 'packages', id, 'plugin.json'), ' ')
      expect(await manager.readUiManifest(id)).toBeNull()
    }
  )

  it('installs same-ref GitHub archives from different repositories as separate plugins', async () => {
    const anthropicsUrl = 'https://github.com/anthropics/skills/archive/refs/heads/main.zip'
    const vercelUrl = 'https://github.com/vercel-labs/agent-skills/archive/refs/heads/main.zip'
    const archives = new Map([
      [anthropicsUrl, await createSkillsZip('docx', 'pdf')],
      [vercelUrl, await createSkillsZip('react-best-practices', 'web-design-guidelines')]
    ])
    vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
      const zip = archives.get(url)
      if (!zip) throw new Error(`Unexpected fetchRemoteFile URL: ${url}`)
      await fs.promises.writeFile(destination, zip)
    })

    const first = await manager.previewInstall({ kind: 'url', target: anthropicsUrl }, 'win-1')
    await manager.confirmInstall(first.previewId, 'win-1')
    const second = await manager.previewInstall({ kind: 'url', target: vercelUrl }, 'win-1')
    expect(second.isUpgrade).toBe(false)
    expect(second.pluginId).not.toBe(first.pluginId)
    await manager.confirmInstall(second.previewId, 'win-1')

    const catalog = await manager.listCatalog()
    expect(catalog).toHaveLength(2)
    const anthropics = catalog.find((entry) => entry.sourceUrl === anthropicsUrl)
    const vercel = catalog.find((entry) => entry.sourceUrl === vercelUrl)
    expect(anthropics?.id).toBe(first.pluginId)
    expect(anthropics?.skills.map((skill) => skill.id).sort()).toEqual(['docx', 'pdf'])
    expect(vercel?.id).toBe(second.pluginId)
    expect(vercel?.skills.map((skill) => skill.id).sort()).toEqual(['react-best-practices', 'web-design-guidelines'])

    const repeat = await manager.previewInstall({ kind: 'url', target: anthropicsUrl }, 'win-1')
    expect(repeat.pluginId).toBe(first.pluginId)
    expect(repeat.isUpgrade).toBe(true)
    await manager.confirmInstall(repeat.previewId, 'win-1')
    expect(await manager.listCatalog()).toHaveLength(2)
  })

  it('upgrades a GitHub attachment when the filename uses an equivalent percent escape', async () => {
    const plainUrl = 'https://github.com/user-attachments/files/12345678/skillforge-skills-0.2.1.zip'
    const escapedUrl = 'https://github.com/user-attachments/files/12345678/skillforge%2Dskills-0.2.1.zip'
    const zip = await createSkillsZip('review', 'format')
    const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (_url, destination) => {
      await fs.promises.writeFile(destination, zip)
    })

    const first = await manager.previewInstall({ kind: 'url', target: plainUrl }, 'win-1')
    await manager.confirmInstall(first.previewId, 'win-1')
    const second = await manager.previewInstall({ kind: 'url', target: escapedUrl }, 'win-1')
    expect(second.pluginId).toBe(first.pluginId)
    expect(second.isUpgrade).toBe(true)
    await manager.confirmInstall(second.previewId, 'win-1')

    expect(await manager.listCatalog()).toMatchObject([{ id: first.pluginId, sourceUrl: escapedUrl }])
    expect(downloadSpy.mock.calls.map(([url]) => url)).toEqual([plainUrl, escapedUrl])
  })

  it('treats percent-encoded equivalent GitHub archive paths as upgrades of the same plugin', async () => {
    const plainUrl = 'https://github.com/vercel-labs/agent-skills/archive/refs/heads/main.zip'
    const encodedRepoUrl = 'https://github.com/vercel-labs/agent%2Dskills/archive/refs/heads/main.zip'
    const encodedArchiveUrl = 'https://github.com/vercel-labs/agent-skills/%61rchive/refs/heads/main.zip'
    const zip = await createSkillsZip('react-best-practices', 'web-design-guidelines')
    const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (_url, destination) => {
      await fs.promises.writeFile(destination, zip)
    })

    const first = await manager.previewInstall({ kind: 'url', target: plainUrl }, 'win-1')
    expect(first.pluginId).not.toBe('main')
    await manager.confirmInstall(first.previewId, 'win-1')

    const second = await manager.previewInstall({ kind: 'url', target: encodedRepoUrl }, 'win-1')
    expect(second.pluginId).toBe(first.pluginId)
    expect(second.isUpgrade).toBe(true)
    await manager.confirmInstall(second.previewId, 'win-1')

    const third = await manager.previewInstall({ kind: 'url', target: encodedArchiveUrl }, 'win-1')
    expect(third.pluginId).toBe(first.pluginId)
    expect(third.isUpgrade).toBe(true)
    await manager.confirmInstall(third.previewId, 'win-1')

    const catalog = await manager.listCatalog()
    expect(catalog).toHaveLength(1)
    expect(catalog).toMatchObject([{ id: first.pluginId, sourceUrl: encodedArchiveUrl }])
    expect(downloadSpy.mock.calls.map(([url]) => url)).toEqual([plainUrl, encodedRepoUrl, encodedArchiveUrl])
  })

  it('installs a local plugin package, projects skills and MCP servers with final paths, toggles enabled, clears data, and uninstalls cleanly', async () => {
    const sourcePkg = path.join(tempRoot, 'source-acme')
    createSamplePackage(sourcePkg, { version: '1.0.0' })

    // 1. Preview
    const preview = await manager.previewInstall({ kind: 'local_dir', target: sourcePkg }, 'win-1')
    expect(preview.pluginId).toBe('acme-tools')
    expect(preview.isUpgrade).toBe(false)
    expect(preview.skills).toHaveLength(1)
    expect(preview.mcpServers).toHaveLength(2)

    // Cross-window confirm must be rejected
    await expect(manager.confirmInstall(preview.previewId, 'win-other')).rejects.toThrow(/different window/i)

    // 2. Confirm install
    const installed = await manager.confirmInstall(preview.previewId, 'win-1')
    expect(installed.id).toBe('acme-tools')
    expect(installed.display.displayName).toBe('Acme Tools')
    expect(installed.installState).toBe('installed-enabled')

    // DB row exists and staging dir is cleaned up (without packagePath or metadataJson columns)
    const dbRow = pluginInstallationService.getById('acme-tools')
    expect(dbRow).not.toBeNull()
    expect('packagePath' in dbRow!).toBe(false)
    expect('metadataJson' in dbRow!).toBe(false)
    expect(dbRow?.version).toBe('1.0.0')
    expect(fs.existsSync(path.join(tempRoot, 'staging', preview.previewId))).toBe(false)

    // Warm catalog & fresh cold-start manager reconstruct metadata from disk
    const warmCatalog = await manager.listCatalog()
    const warmEntry = warmCatalog.find((entry) => entry.id === 'acme-tools')
    expect(warmEntry?.display.displayName).toBe('Acme Tools')
    expect(warmEntry?.skills).toHaveLength(1)
    expect(warmEntry?.mcpServers).toHaveLength(2)

    BaseService.resetInstances()
    const coldManager = new PluginManagerService()
    const coldCatalog = await coldManager.listCatalog()
    const coldEntry = coldCatalog.find((entry) => entry.id === 'acme-tools')
    expect(coldEntry?.display.displayName).toBe('Acme Tools')
    expect(coldEntry?.skills).toHaveLength(1)
    expect(coldEntry?.mcpServers).toHaveLength(2)

    // Projected Skill exists in catalog pointing directly to PluginsPackages without a Data/Skills copy
    const projectedSkills = agentGlobalSkillService.listBySourcePluginId('acme-tools')
    expect(projectedSkills).toHaveLength(1)
    expect(projectedSkills[0]).toMatchObject({
      source: 'plugin',
      sourcePluginId: 'acme-tools',
      sourcePluginSkillPath: 'skills/lint',
      isGlobalEnabled: true
    })
    const expectedPkgDir = fs.realpathSync(path.join(tempRoot, 'packages', 'acme-tools'))
    const skillFolderName = resolvePluginSkillFolderName('acme-tools', 'lint')
    expect(fs.existsSync(path.join(tempRoot, 'skills', skillFolderName))).toBe(false)
    expect(fs.realpathSync(skillService.getInstalledSkillDirectory(projectedSkills[0]))).toBe(
      path.join(expectedPkgDir, 'skills', 'lint')
    )
    const mirrorSkillPath = path.join(tempRoot, 'claude-skills', skillFolderName, 'SKILL.md')
    expect(fs.existsSync(mirrorSkillPath)).toBe(true)
    expect(fs.readFileSync(mirrorSkillPath, 'utf8')).toBe(
      fs.readFileSync(path.join(expectedPkgDir, 'skills', 'lint', 'SKILL.md'), 'utf8')
    )

    // Projected MCP servers point at FINAL installed packagePath & pluginDataDir (not staging)
    const projectedMcps = mcpServerService.listBySourcePluginId('acme-tools')
    expect(projectedMcps).toHaveLength(2)
    const stdioServer = projectedMcps.find((s) => s.type === 'stdio')!
    const expectedDataDir = path.join(tempRoot, 'plugin-data', 'acme-tools')
    expect(stdioServer.installSource).toBe('plugin')
    expect(stdioServer.sourcePluginId).toBe('acme-tools')
    expect(stdioServer.isActive).toBe(true)
    expect(stdioServer.cwd).toBe(path.join(expectedPkgDir, 'bin'))
    expect(mcpServerService.getByIdWithSecrets(stdioServer.id).env?.PLUGIN_ROOT).toBe(expectedPkgDir)
    expect(mcpServerService.getByIdWithSecrets(stdioServer.id).env?.PLUGIN_DATA).toBe(expectedDataDir)
    expect(stdioServer.args).toEqual(['--data', expectedDataDir])

    // 3. Disable cascades to projected skills and MCP servers
    await manager.setEnabled('acme-tools', false)
    expect(pluginInstallationService.getById('acme-tools')?.installState).toBe('installed-disabled')
    expect(agentGlobalSkillService.listBySourcePluginId('acme-tools')[0].isGlobalEnabled).toBe(false)
    expect(mcpServerService.listBySourcePluginId('acme-tools').every((s) => !s.isActive)).toBe(true)
    expect(closeConnectionsSpy).toHaveBeenCalledTimes(2)

    // 4. Upgrade preserves disabled state, adds new skill, removes stale skill
    const sourcePkgV2 = path.join(tempRoot, 'source-acme-v2')
    createSamplePackage(sourcePkgV2, { version: '1.1.0', extraSkill: true, dropFirstSkill: true })
    const upgradePreview = await manager.previewInstall({ kind: 'local_dir', target: sourcePkgV2 }, 'win-1')
    expect(upgradePreview.isUpgrade).toBe(true)
    expect(upgradePreview.existingVersion).toBe('1.0.0')
    const upgraded = await manager.confirmInstall(upgradePreview.previewId, 'win-1')
    expect(upgraded.version).toBe('1.1.0')
    expect(upgraded.installState).toBe('installed-disabled')
    expect(restartServerSpy).not.toHaveBeenCalled()
    const upgradedSkills = agentGlobalSkillService.listBySourcePluginId('acme-tools')
    expect(upgradedSkills.map((s) => s.name)).toEqual(['acme-deploy'])
    expect(upgradedSkills[0].isGlobalEnabled).toBe(false)
    const upgradedCatalog = await manager.listCatalog()
    const upgradedEntry = upgradedCatalog.find((entry) => entry.id === 'acme-tools')
    expect(upgradedEntry?.version).toBe('1.1.0')
    expect(upgradedEntry?.skills.map((s) => s.name)).toEqual(['acme-deploy'])

    // 5. Clear Data purges plugin_kv & data dir while preserving packages/ and user-assets/
    pluginStorageService.setKv('acme-tools', 'state.key', 'value')
    writeFile(path.join(tempRoot, 'plugin-data', 'acme-tools'), 'state.json', '{}')
    writeFile(path.join(tempRoot, 'user-assets', 'acme-tools'), 'export.txt', 'keep me')
    await manager.clearData('acme-tools')
    expect(pluginStorageService.getKv('acme-tools', 'state.key')).toBeUndefined()
    expect(fs.existsSync(path.join(tempRoot, 'plugin-data', 'acme-tools', 'state.json'))).toBe(false)
    expect(fs.existsSync(path.join(tempRoot, 'plugin-data', 'acme-tools'))).toBe(true)
    expect(fs.readdirSync(path.join(tempRoot, 'plugin-data', 'acme-tools'))).toHaveLength(0)
    expect(fs.existsSync(path.join(tempRoot, 'packages', 'acme-tools', 'plugin.json'))).toBe(true)
    expect(fs.existsSync(path.join(tempRoot, 'user-assets', 'acme-tools', 'export.txt'))).toBe(true)

    // 6. Uninstall removes DB row, skills, MCP servers, and package dir
    await manager.uninstall('acme-tools')
    expect(pluginInstallationService.getById('acme-tools')).toBeNull()
    expect(agentGlobalSkillService.listBySourcePluginId('acme-tools')).toHaveLength(0)
    expect(mcpServerService.listBySourcePluginId('acme-tools')).toHaveLength(0)
    expect(fs.existsSync(path.join(tempRoot, 'packages', 'acme-tools'))).toBe(false)
    expect((await manager.listCatalog()).some((entry) => entry.id === 'acme-tools')).toBe(false)
  })

  it('keeps an older colliding package manageable while starting the other builtins', async () => {
    const reserved = path.join(tempRoot, 'reserved-prefix')
    createSamplePackage(reserved, { name: 'builtin.future-plugin' })
    await expect(manager.previewInstall({ kind: 'local_dir', target: reserved }, 'win-1')).rejects.toThrow(
      /conflicts with a built-in/
    )

    const id = 'builtin.files'
    const packageDir = path.join(tempRoot, 'packages', id)
    createSamplePackage(packageDir, { name: id })
    application.get('DbService').withWriteTx((tx) =>
      pluginInstallationService.upsertTx(tx, {
        id,
        source: 'local',
        sourceUrl: packageDir,
        version: '1.0.0',
        digest: 'legacy-digest'
      })
    )
    vi.mocked(registerBuiltinPlugins.getBuiltinServerPlugins).mockRestore()
    const modules = registerBuiltinPlugins
      .getBuiltinServerPlugins()
      .filter((mod) => [id, 'builtin.knowledge'].includes(mod.id))
    vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue(modules)
    await manager._doInit()
    try {
      expect(builtinPluginState.isShadowed(id)).toBe(true)
      expect(manager.listPlugins().filter((item) => item.id === id)).toMatchObject([{ builtin: false }])
      expect(await manager.getCatalogItem('builtin.knowledge')).toMatchObject({ builtin: true })
      await manager.uninstall(id)
      expect(pluginInstallationService.getById(id)).toBeNull()
      expect(builtinPluginState.isShadowed(id)).toBe(false)
      expect(manager.listPlugins().filter((item) => item.id === id)).toMatchObject([
        { id, builtin: true, installState: 'installed-enabled', runtimeState: 'active' }
      ])
      expect(await manager.getCatalogItem(id)).toMatchObject({ id, builtin: true })
      expect(registry.getRuntime(id).runtimeState).toBe('active')
    } finally {
      await manager._doDestroy()
      await registry._doDestroy()
      builtinPluginState.initialize([])
    }
  })

  it('keeps an installation-only plugin setting cleared in either IPC order', async () => {
    const pluginId = 'acme-tools'
    const sourcePkg = path.join(tempRoot, 'source-clear')
    createSamplePackage(sourcePkg)
    const preview = await manager.previewInstall({ kind: 'local_dir', target: sourcePkg }, 'win-1')
    await manager.confirmInstall(preview.previewId, 'win-1')
    expect(manager.listPlugins().find((plugin) => plugin.id === pluginId)).toMatchObject({
      builtin: false,
      runtimeState: 'dormant'
    })

    const otherPluginId = 'acme-other'
    const otherPkg = path.join(tempRoot, 'source-other')
    createSamplePackage(otherPkg, { name: otherPluginId, dropFirstSkill: true })
    const otherPreview = await manager.previewInstall({ kind: 'local_dir', target: otherPkg }, 'win-1')
    await manager.confirmInstall(otherPreview.previewId, 'win-1')

    const ctx = {} as never
    const { generation } = await pluginHandlers['plugin.settings.get']({ pluginId }, ctx)
    const other = await pluginHandlers['plugin.settings.get']({ pluginId: otherPluginId }, ctx)
    const edit = { pluginId, key: 'mode', value: 'old', generation }
    await pluginHandlers['plugin.settings.set'](edit, ctx)
    expect(pluginStorageService.getKv(pluginId, 'settings.mode')?.value).toBe('old')
    await pluginHandlers['plugin.clear_data']({ pluginId }, ctx)
    expect(pluginStorageService.getKv(pluginId, 'settings.mode')).toBeUndefined()
    await expect(pluginHandlers['plugin.settings.set'](edit, ctx)).resolves.toBeUndefined()
    expect(pluginStorageService.getKv(pluginId, 'settings.mode')).toBeUndefined()

    const fresh = await pluginHandlers['plugin.settings.get']({ pluginId }, ctx)
    expect(fresh).toEqual({ generation: generation + 1, values: {} })
    await pluginHandlers['plugin.settings.set']({ ...edit, value: 'fresh', generation: fresh.generation }, ctx)
    expect(pluginStorageService.getKv(pluginId, 'settings.mode')?.value).toBe('fresh')
    await pluginHandlers['plugin.settings.set']({ ...edit, pluginId: otherPluginId, generation: other.generation }, ctx)
    expect(pluginStorageService.getKv(otherPluginId, 'settings.mode')?.value).toBe('old')

    broadcastSpy.mockClear()
    const cleanupStarted = Promise.withResolvers<void>()
    const cleanup = Promise.withResolvers<undefined>()
    const mkdir = vi.spyOn(fs.promises, 'mkdir').mockImplementationOnce(() => {
      cleanupStarted.resolve()
      return cleanup.promise
    })
    const clear = pluginHandlers['plugin.clear_data']({ pluginId }, ctx)
    const failed = expect(clear).rejects.toThrow('directory cleanup failed')
    try {
      await cleanupStarted.promise
      expect(await pluginHandlers['plugin.settings.get']({ pluginId }, ctx)).toEqual({
        generation: fresh.generation + 1,
        values: {}
      })
      await pluginHandlers['plugin.settings.set']({ ...edit, generation: fresh.generation }, ctx)
      expect(pluginStorageService.getKv(pluginId, 'settings.mode')).toBeUndefined()
    } finally {
      mkdir.mockRestore()
      cleanup.reject(new Error('directory cleanup failed'))
      await failed
    }
    expect(broadcastSpy.mock.calls.filter(([event]) => event === 'plugin.storage_cleared')).toEqual([
      [
        'plugin.storage_cleared',
        expect.objectContaining({
          pluginId,
          scope: 'data',
          generation: fresh.generation + 1,
          cacheEpoch: expect.any(Number),
          bootId: expect.any(String)
        })
      ]
    ])
    const afterFailure = await pluginHandlers['plugin.settings.get']({ pluginId }, ctx)
    await pluginHandlers['plugin.settings.set']({ ...edit, generation: afterFailure.generation }, ctx)
    expect(pluginStorageService.getKv(pluginId, 'settings.mode')?.value).toBe('old')
  })

  it('rejects confirmInstall when staged files are modified after preview (digest pin)', async () => {
    const sourcePkg = path.join(tempRoot, 'source-tamper')
    createSamplePackage(sourcePkg)

    const preview = await manager.previewInstall({ kind: 'local_dir', target: sourcePkg }, 'win-1')
    const stagedManifest = path.join(tempRoot, 'staging', preview.previewId, 'package', 'plugin.json')
    fs.appendFileSync(stagedManifest, '\n')

    await expect(manager.confirmInstall(preview.previewId, 'win-1')).rejects.toThrow(/changed since preview/i)
    expect(pluginInstallationService.getById('acme-tools')).toBeNull()
  })

  it('rolls back first skill, MCP servers, package dir, and install row on multi-skill ownership or DB failure', async () => {
    // Part A: pre-existing user skill owns the second skill's managed folder -> nothing installed
    const foreignSource = path.join(tempRoot, 'source-foreign')
    createSamplePackage(foreignSource, { extraSkill: true })
    const foreignManagedFolder = resolvePluginSkillFolderName('acme-tools', 'deploy')
    writeFile(
      path.join(tempRoot, 'skills', foreignManagedFolder),
      'SKILL.md',
      '---\nname: User Owned\ndescription: Pre-existing\n---\nuser content\n'
    )

    const foreignPreview = await manager.previewInstall({ kind: 'local_dir', target: foreignSource }, 'win-1')
    await expect(manager.confirmInstall(foreignPreview.previewId, 'win-1')).rejects.toThrow(
      /conflicts with an existing library directory|already owned by another source/i
    )
    const firstManagedFolder = resolvePluginSkillFolderName('acme-tools', 'lint')
    expect(fs.existsSync(path.join(tempRoot, 'skills', firstManagedFolder))).toBe(false)
    expect(fs.existsSync(path.join(tempRoot, 'skills', foreignManagedFolder, 'SKILL.md'))).toBe(true)
    expect(fs.readFileSync(path.join(tempRoot, 'skills', foreignManagedFolder, 'SKILL.md'), 'utf8')).toContain(
      'user content'
    )
    expect(agentGlobalSkillService.listBySourcePluginId('acme-tools')).toHaveLength(0)
    expect(mcpServerService.listBySourcePluginId('acme-tools')).toHaveLength(0)
    expect(pluginInstallationService.getById('acme-tools')).toBeNull()
    expect(fs.existsSync(path.join(tempRoot, 'packages', 'acme-tools'))).toBe(false)

    // Remove the blocking user skill and test mid-transaction failure after 1st skill insertTx
    fs.rmSync(path.join(tempRoot, 'skills', foreignManagedFolder), { recursive: true, force: true })
    const origInsertTx = agentGlobalSkillService.insertTx.bind(agentGlobalSkillService)
    const insertSpy = vi
      .spyOn(agentGlobalSkillService, 'insertTx')
      .mockImplementationOnce(origInsertTx)
      .mockImplementationOnce(() => {
        throw new Error('simulated second skill DB insert failure')
      })

    try {
      const txFailPreview = await manager.previewInstall({ kind: 'local_dir', target: foreignSource }, 'win-1')
      await expect(manager.confirmInstall(txFailPreview.previewId, 'win-1')).rejects.toThrow(
        /simulated second skill DB insert failure/
      )
      expect(fs.existsSync(path.join(tempRoot, 'skills', firstManagedFolder))).toBe(false)
      expect(fs.existsSync(path.join(tempRoot, 'skills', foreignManagedFolder))).toBe(false)
      expect(agentGlobalSkillService.listBySourcePluginId('acme-tools')).toHaveLength(0)
      expect(mcpServerService.listBySourcePluginId('acme-tools')).toHaveLength(0)
      expect(pluginInstallationService.getById('acme-tools')).toBeNull()
      expect(fs.existsSync(path.join(tempRoot, 'packages', 'acme-tools'))).toBe(false)
    } finally {
      insertSpy.mockRestore()
    }
  })

  it('restores v1 package dir, skills, MCP rows, and DB state if upgrade rename or DB tx fails', async () => {
    const v1Dir = path.join(tempRoot, 'source-rollback-v1')
    createSamplePackage(v1Dir, { version: '1.0.0' })
    const previewV1 = await manager.previewInstall({ kind: 'local_dir', target: v1Dir }, 'win-1')
    await manager.confirmInstall(previewV1.previewId, 'win-1')

    const v1SkillsBefore = agentGlobalSkillService.listBySourcePluginId('acme-tools')
    const v1McpBefore = mcpServerService.listBySourcePluginId('acme-tools')

    // Case A: replacement rename fails after old package dir moved to backupDir -> backup restored
    const v2Dir = path.join(tempRoot, 'source-rollback-v2')
    createSamplePackage(v2Dir, { version: '2.0.0', extraSkill: true })
    const previewV2RenameFail = await manager.previewInstall({ kind: 'local_dir', target: v2Dir }, 'win-1')
    const origRename = fs.promises.rename.bind(fs.promises)
    const finalPackageDir = path.join(tempRoot, 'packages', 'acme-tools')
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (oldPath, newPath) => {
      const oldStr = String(oldPath)
      const newStr = String(newPath)
      if (newStr === finalPackageDir && oldStr.includes('.tmp-')) {
        throw new Error('simulated replacement rename failure')
      }
      return origRename(oldPath, newPath)
    })

    try {
      await expect(manager.confirmInstall(previewV2RenameFail.previewId, 'win-1')).rejects.toThrow(
        /simulated replacement rename failure/
      )
      expect(fs.existsSync(path.join(finalPackageDir, 'plugin.json'))).toBe(true)
      expect(JSON.parse(fs.readFileSync(path.join(finalPackageDir, 'plugin.json'), 'utf8')).version).toBe('1.0.0')
      expect(pluginInstallationService.getById('acme-tools')?.version).toBe('1.0.0')
      expect(agentGlobalSkillService.listBySourcePluginId('acme-tools')).toHaveLength(v1SkillsBefore.length)
      expect(mcpServerService.listBySourcePluginId('acme-tools')).toHaveLength(v1McpBefore.length)
    } finally {
      renameSpy.mockRestore()
    }

    // Case B: v2 DB upsert throws after staging skills & MCP -> v1 intact everywhere
    const previewV2DbFail = await manager.previewInstall({ kind: 'local_dir', target: v2Dir }, 'win-1')
    const upsertSpy = vi.spyOn(pluginInstallationService, 'upsertTx').mockImplementationOnce(() => {
      throw new Error('simulated upgrade upsertTx failure')
    })

    try {
      await expect(manager.confirmInstall(previewV2DbFail.previewId, 'win-1')).rejects.toThrow(
        /simulated upgrade upsertTx failure/
      )
      expect(JSON.parse(fs.readFileSync(path.join(finalPackageDir, 'plugin.json'), 'utf8')).version).toBe('1.0.0')
      expect(pluginInstallationService.getById('acme-tools')?.version).toBe('1.0.0')
      const secondSkillFolder = resolvePluginSkillFolderName('acme-tools', 'deploy')
      expect(fs.existsSync(path.join(tempRoot, 'skills', secondSkillFolder))).toBe(false)
      expect(agentGlobalSkillService.listBySourcePluginId('acme-tools')).toHaveLength(v1SkillsBefore.length)
      expect(mcpServerService.listBySourcePluginId('acme-tools')).toHaveLength(v1McpBefore.length)
    } finally {
      upsertSpy.mockRestore()
    }
  })

  it('rejects colliding normalized skill folder names in previewInstall and syncPluginSkills before any write', async () => {
    const collideDir = path.join(tempRoot, 'source-collide')
    createSamplePackage(collideDir, { dropFirstSkill: true })
    writeFile(
      path.join(collideDir, 'skills', 'foo.bar'),
      'SKILL.md',
      '---\nname: Foo Dot Bar\ndescription: First\n---\nfirst\n'
    )
    writeFile(
      path.join(collideDir, 'skills', 'foo_bar'),
      'SKILL.md',
      '---\nname: Foo Underscore Bar\ndescription: Second\n---\nsecond\n'
    )

    await expect(manager.previewInstall({ kind: 'local_dir', target: collideDir }, 'win-1')).rejects.toThrow(/collid/i)
    expect(fs.existsSync(path.join(tempRoot, 'packages', 'acme-tools'))).toBe(false)

    await expect(
      preparePluginSkillsProjection(
        'acme-tools',
        [
          {
            id: 'foo.bar',
            name: 'Foo Dot Bar',
            description: 'First',
            relativeDir: './skills/foo.bar',
            absoluteDir: path.join(collideDir, 'skills', 'foo.bar')
          },
          {
            id: 'foo_bar',
            name: 'Foo Underscore Bar',
            description: 'Second',
            relativeDir: './skills/foo_bar',
            absoluteDir: path.join(collideDir, 'skills', 'foo_bar')
          }
        ],
        null,
        true
      )
    ).rejects.toThrow(/collid/i)
    const normalizedFolder = resolvePluginSkillFolderName('acme-tools', 'foo.bar')
    expect(fs.existsSync(path.join(tempRoot, 'skills', normalizedFolder))).toBe(false)
    expect(agentGlobalSkillService.listBySourcePluginId('acme-tools')).toHaveLength(0)
  })

  it('clears removed headers on remote MCP server upgrade while preserving server id and clears custom stdio cwd subdirs', async () => {
    const v1Dir = path.join(tempRoot, 'source-remote-v1')
    createSamplePackage(v1Dir, { version: '1.0.0' })
    const manifestV1 = JSON.parse(fs.readFileSync(path.join(v1Dir, 'plugin.json'), 'utf8'))
    manifestV1.mcpServers = {
      remoteApi: {
        type: 'streamable-http',
        url: 'https://mcp.example.com/v1',
        headers: { Authorization: 'Bearer secret-v1-token' }
      },
      localRoot: {
        type: 'stdio',
        command: 'node',
        args: ['-e', '0'],
        cwd: '${PLUGIN_DATA}'
      },
      localWork: {
        type: 'stdio',
        command: 'node',
        args: ['-e', '0'],
        cwd: '${PLUGIN_DATA}/work'
      }
    }
    writeFile(v1Dir, 'plugin.json', JSON.stringify(manifestV1, null, 2))

    const p1 = await manager.previewInstall({ kind: 'local_dir', target: v1Dir }, 'win-1')
    await manager.confirmInstall(p1.previewId, 'win-1')

    const serversV1 = mcpServerService.listBySourcePluginId('acme-tools')
    const remoteBefore = serversV1.find((s) => s.baseUrl === 'https://mcp.example.com/v1')
    expect(mcpServerService.getByIdWithSecrets(remoteBefore!.id).headers).toEqual({
      Authorization: 'Bearer secret-v1-token'
    })
    const pluginDataDir = path.join(tempRoot, 'plugin-data', 'acme-tools')
    const workDataDir = path.join(pluginDataDir, 'work')
    expect(fs.existsSync(pluginDataDir)).toBe(true)
    expect(fs.existsSync(workDataDir)).toBe(true)

    // Clear Data removes existing contents and recreates both root and /work empty directories
    writeFile(pluginDataDir, 'root-state.txt', 'x')
    writeFile(workDataDir, 'work-state.txt', 'y')
    await manager.clearData('acme-tools')
    expect(fs.existsSync(path.join(pluginDataDir, 'root-state.txt'))).toBe(false)
    expect(fs.existsSync(path.join(workDataDir, 'work-state.txt'))).toBe(false)
    expect(fs.existsSync(pluginDataDir)).toBe(true)
    expect(fs.existsSync(workDataDir)).toBe(true)
    expect(fs.readdirSync(workDataDir)).toHaveLength(0)

    // Upgrade v2 drops headers from remoteApi -> preserved server id, headers undefined
    const v2Dir = path.join(tempRoot, 'source-remote-v2')
    createSamplePackage(v2Dir, { version: '2.0.0' })
    const manifestV2 = JSON.parse(fs.readFileSync(path.join(v2Dir, 'plugin.json'), 'utf8'))
    manifestV2.mcpServers = {
      remoteApi: {
        type: 'streamable-http',
        url: 'https://mcp.example.com/v2'
      },
      localRoot: manifestV1.mcpServers.localRoot,
      localWork: manifestV1.mcpServers.localWork
    }
    writeFile(v2Dir, 'plugin.json', JSON.stringify(manifestV2, null, 2))

    const p2 = await manager.previewInstall({ kind: 'local_dir', target: v2Dir }, 'win-1')
    await manager.confirmInstall(p2.previewId, 'win-1')

    const serversV2 = mcpServerService.listBySourcePluginId('acme-tools')
    const remoteAfter = serversV2.find((s) => s.baseUrl === 'https://mcp.example.com/v2')
    expect(remoteAfter?.id).toBe(remoteBefore?.id)
    expect(remoteAfter?.headers).toBeUndefined()
  })

  it('degrades gracefully when installed package directory is unreadable and recovers without stale cache', async () => {
    const sourcePkg = path.join(tempRoot, 'source-missing-dir')
    createSamplePackage(sourcePkg, { version: '1.0.0' })

    const preview = await manager.previewInstall({ kind: 'local_dir', target: sourcePkg }, 'win-1')
    await manager.confirmInstall(preview.previewId, 'win-1')

    const installedPkgDir = path.join(tempRoot, 'packages', 'acme-tools')
    fs.rmSync(installedPkgDir, { recursive: true, force: true })

    BaseService.resetInstances()
    const coldManager = new PluginManagerService()
    const degradedCatalog = await coldManager.listCatalog()
    const degradedEntry = degradedCatalog.find((entry) => entry.id === 'acme-tools')
    expect(degradedEntry).toBeDefined()
    expect(degradedEntry?.display.displayName).toBe('Acme Tools')
    expect(degradedEntry?.skills).toEqual([])
    expect(degradedEntry?.mcpServers).toEqual([])
    expect(degradedEntry?.diagnostics).toContainEqual(
      expect.objectContaining({
        level: 'error',
        code: 'PACKAGE_UNREADABLE'
      })
    )

    // Restoring package files recovers full metadata because fallback was not cached
    createSamplePackage(installedPkgDir, { version: '1.0.0' })
    const recoveredCatalog = await coldManager.listCatalog()
    const recoveredEntry = recoveredCatalog.find((entry) => entry.id === 'acme-tools')
    expect(recoveredEntry?.display.displayName).toBe('Acme Tools')
    expect(recoveredEntry?.skills).toHaveLength(1)
    expect(recoveredEntry?.mcpServers).toHaveLength(2)
    expect(recoveredEntry?.diagnostics?.some((d) => d.code === 'PACKAGE_UNREADABLE')).toBe(false)

    // Removing the package directory again still lets uninstall clean up cleanly
    fs.rmSync(installedPkgDir, { recursive: true, force: true })
    await manager.uninstall('acme-tools')
    expect(pluginInstallationService.getById('acme-tools')).toBeNull()
  })

  it('serializes cold catalog reads with upgrade publication and rollback so rejected v2 skills never leak', async () => {
    const v1Dir = path.join(tempRoot, 'source-cold-race-v1')
    createSamplePackage(v1Dir, { version: '1.0.0' })
    const p1 = await manager.previewInstall({ kind: 'local_dir', target: v1Dir }, 'win-1')
    await manager.confirmInstall(p1.previewId, 'win-1')

    // Clear in-memory metadata cache to simulate a cold catalog before Settings > Plugins opens
    ;(manager as any).metadataCache.clear()

    const v2Dir = path.join(tempRoot, 'source-cold-race-v2')
    createSamplePackage(v2Dir, { version: '2.0.0', extraSkill: true })
    const p2 = await manager.previewInstall({ kind: 'local_dir', target: v2Dir }, 'win-1')

    const swapped = createDeferred<void>()
    const proceed = createDeferred<void>()
    const origPrepare = skillService.preparePluginSkillsSync.bind(skillService)
    const prepareSpy = vi
      .spyOn(skillService, 'preparePluginSkillsSync')
      .mockImplementationOnce(async (pluginId, desired, enabled, options) => {
        swapped.resolve(undefined)
        await proceed.promise
        return origPrepare(pluginId, desired, enabled, options)
      })
    const insertSpy = vi.spyOn(agentGlobalSkillService, 'insertTx').mockImplementationOnce(() => {
      throw new Error('simulated v2 skill DB failure')
    })

    try {
      const confirmPromise = manager.confirmInstall(p2.previewId, 'win-1')
      const expectRejected = expect(confirmPromise).rejects.toThrow(/simulated v2 skill DB failure/)

      // Pause after packages/acme-tools has been swapped to v2 on disk
      await swapped.promise

      let coldSettled = false
      const coldPromise = manager.listCatalog().then((res) => {
        coldSettled = true
        return res
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(coldSettled).toBe(false)

      proceed.resolve(undefined)
      await expectRejected

      const coldCatalog = await coldPromise
      const coldEntry = coldCatalog.find((entry) => entry.id === 'acme-tools')
      expect(coldEntry?.version).toBe('1.0.0')
      expect(coldEntry?.skills.map((s) => s.name)).toEqual(['acme-lint'])

      const afterCatalog = await manager.listCatalog()
      const afterEntry = afterCatalog.find((entry) => entry.id === 'acme-tools')
      expect(afterEntry?.version).toBe('1.0.0')
      expect(afterEntry?.skills.map((s) => s.name)).toEqual(['acme-lint'])

      const restoredMirror = path.join(
        tempRoot,
        'claude-skills',
        resolvePluginSkillFolderName('acme-tools', 'lint'),
        'SKILL.md'
      )
      expect(fs.existsSync(restoredMirror)).toBe(true)
      expect(fs.readFileSync(restoredMirror, 'utf8')).toBe(
        fs.readFileSync(path.join(tempRoot, 'packages', 'acme-tools', 'skills', 'lint', 'SKILL.md'), 'utf8')
      )
    } finally {
      insertSpy.mockRestore()
      prepareSpy.mockRestore()
    }
  })

  it('deletes stale MCP servers atomically with plugin_installation and rolls back cleanly if commit fails', async () => {
    const v1Dir = path.join(tempRoot, 'source-atomic-mcp-v1')
    createSamplePackage(v1Dir, { version: '1.0.0' })
    const p1 = await manager.previewInstall({ kind: 'local_dir', target: v1Dir }, 'win-1')
    await manager.confirmInstall(p1.previewId, 'win-1')

    const v1Servers = mcpServerService.listBySourcePluginId('acme-tools')
    expect(v1Servers).toHaveLength(2)
    const v1Components = pluginComponentService.listByPluginAndKind('acme-tools', 'mcp')
    const docsTargetId = v1Components.find((c) => c.componentKey === 'docs')?.targetId
    const runnerTargetId = v1Components.find((c) => c.componentKey === 'runner')?.targetId
    const docsV1 = v1Servers.find((s) => s.id === docsTargetId)!
    const runnerV1 = v1Servers.find((s) => s.id === runnerTargetId)!
    expect(docsV1).toBeDefined()
    expect(runnerV1).toBeDefined()
    expect(docsV1.reference).toBeUndefined()
    expect(runnerV1.reference).toBeUndefined()

    // Part A: v2 drops `docs`; DB row is already deleted before post-commit cleanup even if runtime cleanup fails
    const v2Dir = path.join(tempRoot, 'source-atomic-mcp-v2')
    createSamplePackage(v2Dir, { version: '2.0.0' })
    writeFile(
      v2Dir,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          runner: {
            command: './bin/mcp.js',
            args: ['--data', '${PLUGIN_DATA}'],
            cwd: './bin'
          }
        }
      })
    )
    let rowsSeenDuringCleanup: McpServer[] = []
    cleanupRemovedServerSpy.mockImplementationOnce(async () => {
      rowsSeenDuringCleanup = mcpServerService.listBySourcePluginId('acme-tools')
      throw new Error('simulated post-commit cleanup error')
    })

    const p2 = await manager.previewInstall({ kind: 'local_dir', target: v2Dir }, 'win-1')
    const upgraded = await manager.confirmInstall(p2.previewId, 'win-1')
    expect(upgraded.version).toBe('2.0.0')
    expect(cleanupRemovedServerSpy).toHaveBeenCalledTimes(1)
    expect(cleanupRemovedServerSpy).toHaveBeenCalledWith(expect.objectContaining({ id: docsV1.id, name: docsV1.name }))
    expect(rowsSeenDuringCleanup.map((s) => s.id)).toEqual([runnerV1.id])
    expect(mcpServerService.listBySourcePluginId('acme-tools').map((s) => s.id)).toEqual([runnerV1.id])

    // Part B: v3 drops `runner` too, but upsertTx fails -> SQLite rolls back stale delete atomically
    const v3Dir = path.join(tempRoot, 'source-atomic-mcp-v3')
    createSamplePackage(v3Dir, { version: '3.0.0' })
    writeFile(v3Dir, 'mcp.json', JSON.stringify({ mcpServers: {} }))
    const p3 = await manager.previewInstall({ kind: 'local_dir', target: v3Dir }, 'win-1')
    const upsertSpy = vi.spyOn(pluginInstallationService, 'upsertTx').mockImplementationOnce(() => {
      throw new Error('simulated upsertTx failure on drop')
    })

    try {
      await expect(manager.confirmInstall(p3.previewId, 'win-1')).rejects.toThrow(/simulated upsertTx failure on drop/)
      expect(cleanupRemovedServerSpy).toHaveBeenCalledTimes(1)
      expect(pluginInstallationService.getById('acme-tools')?.version).toBe('2.0.0')
      expect(mcpServerService.listBySourcePluginId('acme-tools').map((s) => s.id)).toEqual([runnerV1.id])
    } finally {
      upsertSpy.mockRestore()
    }
  })

  it('installs .dxt / .mcpb buffers through previewInstallArchiveBuffer, hydrates projected IDs, and enforces uninstall guards', async () => {
    const zip = new JSZip()
    zip.file(
      'manifest.json',
      JSON.stringify({
        dxt_version: '0.1',
        name: 'Sample DXT Tool',
        display_name: 'Sample DXT Display',
        version: '1.2.0',
        description: 'Run DXT server',
        homepage: 'https://dxt.example',
        keywords: ['dxt', 'mcp'],
        author: { name: 'Example Dev', url: 'https://dxt.example/dev' },
        server: {
          type: 'node',
          entry_point: 'server/index.js',
          mcp_config: {
            command: 'node',
            args: ['${__dirname}/server/index.js', '--token=${user_config.token}']
          }
        }
      })
    )
    zip.file('server/index.js', 'console.log("hello dxt")')
    const rawZip = await zip.generateAsync({ type: 'nodebuffer' })
    const arrayBuffer = Uint8Array.from(rawZip).buffer

    const preview = await manager.previewInstallArchiveBuffer(arrayBuffer, 'sample.dxt', 'win-1')
    expect(preview.manifestSource).toBe('manifest.json')
    expect(preview.mcpServers).toHaveLength(1)

    const cjkPreview = await manager.previewInstallArchiveBuffer(arrayBuffer, '插件.dxt', 'win-1')
    expect(cjkPreview.manifestSource).toBe('manifest.json')
    expect(cjkPreview.mcpServers).toHaveLength(1)

    const installed = await manager.confirmInstall(preview.previewId, 'win-1')
    expect(installed.id).toBe('sample-dxt-tool')
    const projectedMcp = mcpServerService.listBySourcePluginId('sample-dxt-tool')[0]
    expect(projectedMcp).toBeDefined()
    expect(projectedMcp).toMatchObject({
      name: 'Sample DXT Display',
      installSource: 'plugin',
      sourcePluginId: 'sample-dxt-tool',
      description: 'Run DXT server',
      provider: 'Example Dev',
      providerUrl: 'https://dxt.example/dev',
      tags: ['dxt', 'mcp']
    })
    expect(installed.mcpServers[0]?.installedServerId).toBe(projectedMcp.id)
    expect(pluginComponentService.listByPluginAndKind('sample-dxt-tool', 'mcp')).toEqual([
      expect.objectContaining({ componentKey: 'default', targetId: projectedMcp.id, relativePath: '.' })
    ])
    expect(refreshToolsSpy).toHaveBeenCalledWith(projectedMcp.id)

    const catalog = await manager.listCatalog()
    const dxtCatalogEntry = catalog.find((entry) => entry.id === 'sample-dxt-tool')
    expect(dxtCatalogEntry?.mcpServers[0]?.installedServerId).toBe(projectedMcp.id)

    await manager.uninstall('sample-dxt-tool')
    expect(cleanupRemovedServerSpy).toHaveBeenCalledWith(expect.objectContaining({ id: projectedMcp.id }))
    expect(mcpServerService.listBySourcePluginId('sample-dxt-tool')).toHaveLength(0)
    expect(pluginComponentService.listByPlugin('sample-dxt-tool')).toEqual([])
  })

  it('hydrates installedSkillId / installedServerId and blocks direct SkillService.uninstall for plugin skills', async () => {
    const sourcePkg = path.join(tempRoot, 'source-hydrate')
    createSamplePackage(sourcePkg, { version: '1.0.0' })
    const preview = await manager.previewInstall({ kind: 'local_dir', target: sourcePkg }, 'win-1')
    const installed = await manager.confirmInstall(preview.previewId, 'win-1')

    const skillRow = agentGlobalSkillService.listBySourcePluginId('acme-tools')[0]
    const serverRow = mcpServerService.listBySourcePluginId('acme-tools').find((s) => s.type === 'stdio')!
    expect(installed.skills[0]?.installedSkillId).toBe(skillRow.id)
    expect(installed.mcpServers.find((s) => s.key === 'runner')?.installedServerId).toBe(serverRow.id)

    await expect(skillService.uninstall(skillRow.id)).rejects.toThrow(/managed by plugin "acme-tools"/)
    expect(agentGlobalSkillService.getById(skillRow.id)).not.toBeNull()

    await manager.uninstall('acme-tools')
    expect(agentGlobalSkillService.getById(skillRow.id)).toBeNull()
  })

  it('rejects unrelated plugins or archives whose derived IDs collide before replacing files or data', async () => {
    const existingDir = path.join(tempRoot, 'source-demo-plugin')
    writeFile(
      existingDir,
      'plugin.json',
      JSON.stringify({ name: 'demo-tools', version: '1.0.0', description: 'Original plugin' })
    )
    writeFile(existingDir, 'skills/hello/SKILL.md', '---\nname: hello\ndescription: Hello\n---\n# Hello\n')
    const existingPreview = await manager.previewInstall({ kind: 'local_dir', target: existingDir }, 'win-1')
    await manager.confirmInstall(existingPreview.previewId, 'win-1')
    pluginStorageService.setKv('demo-tools', 'user.key', 'keep-me')

    const makeArchiveBuffer = async (manifest: Record<string, unknown>): Promise<ArrayBuffer> => {
      const zip = new JSZip()
      zip.file('manifest.json', JSON.stringify(manifest))
      zip.file('server/index.js', 'console.log("server")')
      const buf = await zip.generateAsync({ type: 'nodebuffer' })
      return Uint8Array.from(buf).buffer
    }

    // Cross-format collision: DXT archive named `demo-tools` cannot overwrite existing `plugin.json` plugin
    const collidingDxt = await makeArchiveBuffer({
      dxt_version: '0.1',
      name: 'demo-tools',
      version: '9.9.9',
      author: { name: 'Other Vendor' },
      server: {
        type: 'node',
        entry_point: 'server/index.js',
        mcp_config: { command: 'node', args: ['server/index.js'] }
      }
    })
    await expect(manager.previewInstallArchiveBuffer(collidingDxt, 'demo-tools.dxt', 'win-1')).rejects.toThrow(
      /already installed by a different package/i
    )
    expect(pluginInstallationService.getById('demo-tools')?.version).toBe('1.0.0')
    expect(pluginStorageService.getKv('demo-tools', 'user.key')).toMatchObject({ value: 'keep-me' })
    expect(agentGlobalSkillService.listBySourcePluginId('demo-tools')).toHaveLength(1)

    // Matching DXT v1 -> DXT v2 works, while raw name or author mismatch is rejected
    const legitV1 = await makeArchiveBuffer({
      dxt_version: '0.1',
      name: 'Acme DXT',
      version: '1.0.0',
      author: { name: 'Acme Corp' },
      server: {
        type: 'node',
        entry_point: 'server/index.js',
        mcp_config: { command: 'node', args: ['server/index.js'] }
      }
    })
    const previewLegitV1 = await manager.previewInstallArchiveBuffer(legitV1, 'acme.dxt', 'win-1')
    expect(previewLegitV1.isUpgrade).toBe(false)

    // TOCTOU race check: install another preview before previewLegitV1 confirms
    const rivalPreview = await manager.previewInstallArchiveBuffer(legitV1, 'acme-rival.dxt', 'win-1')
    await manager.confirmInstall(rivalPreview.previewId, 'win-1')
    await expect(manager.confirmInstall(previewLegitV1.previewId, 'win-1')).rejects.toThrow(/installed after preview/i)

    // Stripped/different author and raw name normalization collision both reject
    const wrongRawName = await makeArchiveBuffer({
      dxt_version: '0.1',
      name: 'acme_dxt',
      version: '1.1.0',
      author: { name: 'Acme Corp' },
      server: {
        type: 'node',
        entry_point: 'server/index.js',
        mcp_config: { command: 'node', args: ['server/index.js'] }
      }
    })
    await expect(manager.previewInstallArchiveBuffer(wrongRawName, 'acme_dxt.dxt', 'win-1')).rejects.toThrow(
      /already installed by a different package/i
    )

    const missingAuthor = await makeArchiveBuffer({
      dxt_version: '0.1',
      name: 'Acme DXT',
      version: '1.1.0',
      server: {
        type: 'node',
        entry_point: 'server/index.js',
        mcp_config: { command: 'node', args: ['server/index.js'] }
      }
    })
    await expect(manager.previewInstallArchiveBuffer(missingAuthor, 'acme-no-author.dxt', 'win-1')).rejects.toThrow(
      /already installed by a different package/i
    )

    const legitV2 = await makeArchiveBuffer({
      dxt_version: '0.1',
      name: 'Acme DXT',
      version: '2.0.0',
      author: { name: 'Acme Corp' },
      server: {
        type: 'node',
        entry_point: 'server/index.js',
        mcp_config: { command: 'node', args: ['server/index.js'] }
      }
    })
    const previewV2 = await manager.previewInstallArchiveBuffer(legitV2, 'acme-v2.dxt', 'win-1')
    expect(previewV2.isUpgrade).toBe(true)
    expect(previewV2.existingVersion).toBe('1.0.0')
    const upgraded = await manager.confirmInstall(previewV2.previewId, 'win-1')
    expect(upgraded.version).toBe('2.0.0')
  })

  it('starts an initial tool refresh on archive import so server status reaches connected or error without manual retry', async () => {
    catalogServiceOverride = new McpCatalogService()
    const zip = new JSZip()
    zip.file(
      'manifest.json',
      JSON.stringify({
        dxt_version: '0.1',
        name: 'Auto Connect DXT',
        version: '1.0.0',
        server: { type: 'node', entry_point: 'server.js', mcp_config: { command: 'node', args: ['server.js'] } }
      })
    )
    zip.file('server.js', 'console.log("ok")')
    const rawZip = await zip.generateAsync({ type: 'nodebuffer' })
    const arrayBuffer = Uint8Array.from(rawZip).buffer

    listToolsSpy.mockResolvedValueOnce([{ name: 'ping', inputSchema: { type: 'object', properties: {} } }])
    const p1 = await manager.previewInstallArchiveBuffer(arrayBuffer, 'auto-connect.dxt', 'win-1')
    const installed1 = await manager.confirmInstall(p1.previewId, 'win-1')
    const serverId1 = installed1.mcpServers[0]?.installedServerId
    expect(serverId1).toBeTruthy()
    await vi.waitFor(() => {
      expect(application.get('CacheService').getShared(`mcp.status.${serverId1}`)).toMatchObject({ state: 'connected' })
    })

    const zipV2 = new JSZip()
    zipV2.file(
      'manifest.json',
      JSON.stringify({
        dxt_version: '0.1',
        name: 'Auto Connect Failing DXT',
        version: '1.0.0',
        server: { type: 'node', entry_point: 'server.js', mcp_config: { command: 'node', args: ['server.js'] } }
      })
    )
    zipV2.file('server.js', 'console.log("v2")')
    const arrayBufferV2 = Uint8Array.from(await zipV2.generateAsync({ type: 'nodebuffer' })).buffer

    listToolsSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    const p2 = await manager.previewInstallArchiveBuffer(arrayBufferV2, 'auto-connect-failing.dxt', 'win-1')
    const installed2 = await manager.confirmInstall(p2.previewId, 'win-1')
    const serverId2 = installed2.mcpServers[0]?.installedServerId
    expect(serverId2).toBeTruthy()
    await vi.waitFor(() => {
      expect(application.get('CacheService').getShared(`mcp.status.${serverId2}`)).toMatchObject({ state: 'error' })
    })
  })

  it('restarts running MCP servers when an enabled plugin upgrades with an unchanged launch config', async () => {
    const sourceV1 = path.join(tempRoot, 'source-restart-v1')
    createSamplePackage(sourceV1, { version: '1.0.0' })
    const p1 = await manager.previewInstall({ kind: 'local_dir', target: sourceV1 }, 'win-1')
    await manager.confirmInstall(p1.previewId, 'win-1')
    const before = mcpServerService.listBySourcePluginId('acme-tools')
    expect(before).toHaveLength(2)
    expect(restartServerSpy).not.toHaveBeenCalled()

    const sourceV2 = path.join(tempRoot, 'source-restart-v2')
    createSamplePackage(sourceV2, { version: '1.1.0' })
    const p2 = await manager.previewInstall({ kind: 'local_dir', target: sourceV2 }, 'win-1')
    const upgraded = await manager.confirmInstall(p2.previewId, 'win-1')
    expect(upgraded.version).toBe('1.1.0')

    const after = mcpServerService.listBySourcePluginId('acme-tools')
    for (const server of before) {
      const current = after.find((s) => s.id === server.id)!
      expect(current).toMatchObject({ command: server.command, args: server.args, cwd: server.cwd, env: server.env })
      expect(restartServerSpy).toHaveBeenCalledWith(server.id, null)
    }
    expect(restartServerSpy).toHaveBeenCalledTimes(before.length)
  })

  it('preserves MCP server ID and agent bindings across contained sibling arg upgrades and invalid replacement upgrades', async () => {
    const v1Dir = path.join(tempRoot, 'source-binding-v1')
    writeFile(v1Dir, 'plugin.json', JSON.stringify({ name: 'bound-tools', version: '1.0.0' }))
    writeFile(v1Dir, 'server/index.js', 'console.log("v1")')
    writeFile(v1Dir, 'config.json', '{"mode":"v1"}')
    writeFile(
      v1Dir,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          runner: { command: 'node', cwd: './server', args: ['index.js'] }
        }
      })
    )

    const p1 = await manager.previewInstall({ kind: 'local_dir', target: v1Dir }, 'win-1')
    await manager.confirmInstall(p1.previewId, 'win-1')
    const serverV1 = mcpServerService.listBySourcePluginId('bound-tools')[0]
    expect(serverV1).toBeDefined()

    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await dbh.db.insert(agentTable).values({
      id: agentId,
      type: 'claude-code',
      name: 'Bound Agent',
      instructions: 'Be helpful.',
      model: null,
      orderKey: 'a0'
    })
    await dbh.db.insert(agentMcpServerTable).values({ agentId, mcpServerId: serverV1.id })

    // Upgrade to v2 using contained sibling argument `../config.json` with `cwd: './server'`
    const v2Dir = path.join(tempRoot, 'source-binding-v2')
    writeFile(v2Dir, 'plugin.json', JSON.stringify({ name: 'bound-tools', version: '2.0.0' }))
    writeFile(v2Dir, 'server/index.js', 'console.log("v2")')
    writeFile(v2Dir, 'config.json', '{"mode":"v2"}')
    writeFile(
      v2Dir,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          runner: { command: 'node', cwd: './server', args: ['../config.json'] }
        }
      })
    )

    const p2 = await manager.previewInstall({ kind: 'local_dir', target: v2Dir }, 'win-1')
    expect(p2.mcpServers).toHaveLength(1)
    await manager.confirmInstall(p2.previewId, 'win-1')

    const serverV2 = mcpServerService.listBySourcePluginId('bound-tools')[0]
    expect(serverV2.id).toBe(serverV1.id)
    expect(serverV2.args).toEqual(['../config.json'])
    expect(await dbh.db.select().from(agentMcpServerTable)).toEqual([
      expect.objectContaining({ agentId, mcpServerId: serverV1.id })
    ])

    // Upgrade to v3 where `runner` omits the old entrypoint and fails arg containment ->
    // upgrade rejects and restores runnable v2 package alongside existing row and agent binding.
    const v3Dir = path.join(tempRoot, 'source-binding-v3')
    writeFile(v3Dir, 'plugin.json', JSON.stringify({ name: 'bound-tools', version: '3.0.0' }))
    writeFile(v3Dir, 'broken.txt', 'missing server/index.js')
    writeFile(
      v3Dir,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          runner: { command: 'node', cwd: './server', args: ['../../outside.json'] }
        }
      })
    )

    const p3 = await manager.previewInstall({ kind: 'local_dir', target: v3Dir }, 'win-1')
    expect(p3.mcpServers).toEqual([])
    await expect(manager.confirmInstall(p3.previewId, 'win-1')).rejects.toThrow(/failed validation/i)

    const restoredPlugin = pluginInstallationService.getById('bound-tools')
    expect(restoredPlugin?.version).toBe('2.0.0')
    expect(fs.readFileSync(path.join(tempRoot, 'packages', 'bound-tools', 'server', 'index.js'), 'utf-8')).toBe(
      'console.log("v2")'
    )
    const serverV3 = mcpServerService.listBySourcePluginId('bound-tools')
    expect(serverV3).toHaveLength(1)
    expect(serverV3[0].id).toBe(serverV1.id)
    expect(serverV3[0].args).toEqual(['../config.json'])
    expect(await dbh.db.select().from(agentMcpServerTable)).toEqual([
      expect.objectContaining({ agentId, mcpServerId: serverV1.id })
    ])
  })

  it('installs multi-skill directories without plugin.json via installPackageDirect, survives cold restart, and cleans up on uninstall', async () => {
    const bundleDir = path.join(tempRoot, 'multi-skill-bundle')
    writeFile(
      bundleDir,
      'skills/alpha/SKILL.md',
      '---\nname: Alpha Skill\ndescription: First bundled skill\n---\n# Alpha\n'
    )
    writeFile(
      bundleDir,
      'skills/beta/SKILL.md',
      '---\nname: Beta Skill\ndescription: Second bundled skill\n---\n# Beta\n'
    )

    const installed = await manager.installPackageDirect({ kind: 'local_dir', target: bundleDir })
    expect(installed.manifestSource).toBe('skills-collection')
    expect(installed.skills.map((s) => s.id)).toEqual(['alpha', 'beta'])
    expect(pluginInstallationService.getById(installed.id)).not.toBeNull()

    const projected = agentGlobalSkillService.listBySourcePluginId(installed.id)
    expect(projected).toHaveLength(2)
    for (const row of projected) {
      expect(row.source).toBe('plugin')
      expect(row.sourcePluginId).toBe(installed.id)
    }

    BaseService.resetInstances()
    const coldManager = new PluginManagerService()
    const coldCatalog = await coldManager.listCatalog()
    const reloaded = coldCatalog.find((entry) => entry.id === installed.id)
    expect(reloaded?.manifestSource).toBe('skills-collection')
    expect(reloaded?.skills).toHaveLength(2)
    expect(reloaded?.skills.map((s) => s.installedSkillId)).toEqual(expect.arrayContaining(projected.map((p) => p.id)))

    expect(pluginComponentService.listByPluginAndKind(installed.id, 'skill')).toHaveLength(2)

    await manager.uninstall(installed.id)
    expect(pluginInstallationService.getById(installed.id)).toBeNull()
    expect(pluginComponentService.listByPlugin(installed.id)).toEqual([])
    expect(agentGlobalSkillService.listBySourcePluginId(installed.id)).toHaveLength(0)
  })

  it('reloads skills-only plugin packages with stray empty plugin.json: {} on cold start without failing listCatalog', async () => {
    const dir = path.join(tempRoot, 'stray-empty-plugin-json')
    writeFile(dir, 'plugin.json', '{}')
    writeFile(dir, 'SKILL.md', '---\nname: Stray Skill\ndescription: Cold-start fallback test\n---\n# Stray\n')

    const { catalogItem: installed, projectedSkills } = await manager.installStagedDirectoryDirect({
      fetched: {
        sourceKind: 'local',
        sourceUrl: dir,
        commitSha: null,
        packageRoot: dir,
        fallbackName: 'Stray Empty Skill'
      },
      pluginIdOverride: 'stray-empty-skill-plugin',
      displayNameOverride: 'Stray Empty Skill',
      parseMode: 'skills-only',
      minProjectedSkills: 1
    })
    expect(installed.manifestSource).toBe('SKILL.md')
    expect(installed.skills).toHaveLength(1)
    expect(projectedSkills).toHaveLength(1)

    BaseService.resetInstances()
    const coldManager = new PluginManagerService()
    const coldCatalog = await coldManager.listCatalog()
    const reloaded = coldCatalog.find((entry) => entry.id === 'stray-empty-skill-plugin')
    expect(reloaded?.manifestSource).toBe('SKILL.md')
    expect(reloaded?.skills).toHaveLength(1)
    expect(reloaded?.skills[0]?.installedSkillId).toBe(projectedSkills[0]?.id)
  })

  it('rejects an MCP-only Skills confirmation, cleans up and allows a fresh plugin install', async () => {
    const target = path.join(tempRoot, 'docs-tools')
    writeFile(target, 'mcp.json', JSON.stringify({ mcpServers: { docs: { command: 'node', args: ['docs.js'] } } }))
    const source = { kind: 'local_dir', target } as const
    const preview = await manager.previewInstall(source, 'win-1')
    expect(preview.skills).toHaveLength(0)
    expect(preview.mcpServers).toHaveLength(1)

    await expect(manager.confirmInstall(preview.previewId, 'win-1', { minProjectedSkills: 1 })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    })
    expect(pluginInstallationService.getById(preview.pluginId)).toBeNull()
    expect(mcpServerService.listBySourcePluginId(preview.pluginId)).toHaveLength(0)
    expect(fs.existsSync(path.join(tempRoot, 'staging', preview.previewId))).toBe(false)

    const retry = await manager.previewInstall(source, 'win-1')
    const installed = await manager.confirmInstall(retry.previewId, 'win-1')
    expect(installed.skills).toHaveLength(0)
    expect(installed.mcpServers).toHaveLength(1)
    expect(mcpServerService.listBySourcePluginId(installed.id)).toHaveLength(1)
  })

  it('projects both skills and MCP servers when confirming a mixed package from Skills', async () => {
    const target = path.join(tempRoot, 'mixed-tools')
    writeFile(target, 'skills/lint/SKILL.md', '---\nname: lint\ndescription: Run lint\n---\n# Lint')
    writeFile(target, 'mcp.json', JSON.stringify({ mcpServers: { docs: { command: 'node', args: ['docs.js'] } } }))
    const preview = await manager.previewInstall({ kind: 'local_dir', target }, 'win-1')
    const installed = await manager.confirmInstall(preview.previewId, 'win-1', { minProjectedSkills: 1 })
    expect(installed.skills).toHaveLength(1)
    expect(installed.skills[0]?.installedSkillId).toBeTruthy()
    expect(installed.mcpServers).toHaveLength(1)
    expect(installed.mcpServers[0]?.installedServerId).toBeTruthy()
  })

  it('installs standalone mcp.json without plugin.json, hydrates via plugin_component, and uninstalls cleanly', async () => {
    const dir = path.join(tempRoot, 'standalone-mcp-config-bundle')
    writeFile(
      dir,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          search: {
            command: 'npx',
            args: ['-y', '@example/search-mcp']
          }
        }
      })
    )

    const installed = await manager.installPackageDirect(
      { kind: 'local_dir', target: dir },
      { pluginIdOverride: 'standalone-search-mcp', displayNameOverride: 'Standalone Search' }
    )
    expect(installed.manifestSource).toBe('mcp.json')
    expect(installed.mcpServers).toHaveLength(1)
    const serverId = installed.mcpServers[0]?.installedServerId
    expect(serverId).toBeTruthy()
    expect(pluginComponentService.listByPluginAndKind('standalone-search-mcp', 'mcp')).toEqual([
      expect.objectContaining({ componentKey: 'search', targetId: serverId, relativePath: '.' })
    ])

    await manager.uninstall('standalone-search-mcp')
    expect(pluginComponentService.listByPlugin('standalone-search-mcp')).toEqual([])
    expect(mcpServerService.listBySourcePluginId('standalone-search-mcp')).toHaveLength(0)
  })

  it('preserves per-skill disable preferences across parent plugin disable/enable and disabled upgrades', async () => {
    const sourceV1 = path.join(tempRoot, 'source-pref-v1')
    createSamplePackage(sourceV1, { version: '1.0.0', extraSkill: true })

    const p1 = await manager.previewInstall({ kind: 'local_dir', target: sourceV1 }, 'win-1')
    await manager.confirmInstall(p1.previewId, 'win-1')

    const agentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    await dbh.db.insert(agentTable).values({
      id: agentId,
      type: 'claude-code',
      name: 'Skill Pref Agent',
      instructions: 'Be helpful.',
      model: null,
      orderKey: 'a0'
    })

    const rawById = (id: string) => pluginComponentService.getByTarget('skill', id)?.enabled
    const effectiveById = (id: string) => ({
      fromGet: agentGlobalSkillService.getById(id)?.isGlobalEnabled,
      fromList: agentGlobalSkillService.list().find((s) => s.id === id)?.isGlobalEnabled
    })
    const agentSkillIds = () => agentGlobalSkillService.list({ agentId }).map((s) => s.id)

    const initialSkills = agentGlobalSkillService.listBySourcePluginId('acme-tools')
    const skillA = initialSkills.find((s) => s.name === 'acme-lint')!
    const skillB = initialSkills.find((s) => s.name === 'acme-deploy')!
    expect(skillA).toBeDefined()
    expect(skillB).toBeDefined()

    // 1. Fresh install -> both skills raw true, effective true, both in list({ agentId })
    expect(rawById(skillA.id)).toBe(true)
    expect(rawById(skillB.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: true, fromList: true })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: true, fromList: true })
    expect(agentSkillIds()).toEqual(expect.arrayContaining([skillA.id, skillB.id]))

    // 2. Individually disable A -> A raw false, effective false, absent from list({ agentId }); B unchanged
    agentGlobalSkillService.updateGlobalEnabled(skillA.id, false)
    expect(rawById(skillA.id)).toBe(false)
    expect(rawById(skillB.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: true, fromList: true })
    expect(agentSkillIds()).not.toContain(skillA.id)
    expect(agentSkillIds()).toContain(skillB.id)

    // 3. Disable parent plugin -> raw unchanged (false / true), both effective false, neither in list({ agentId })
    await manager.setEnabled('acme-tools', false)
    expect(rawById(skillA.id)).toBe(false)
    expect(rawById(skillB.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: false, fromList: false })
    expect(agentSkillIds()).not.toContain(skillA.id)
    expect(agentSkillIds()).not.toContain(skillB.id)

    // 4. Re-enable parent plugin -> A stays raw false / effective false / absent; B raw true / effective true / present
    await manager.setEnabled('acme-tools', true)
    expect(rawById(skillA.id)).toBe(false)
    expect(rawById(skillB.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: true, fromList: true })
    expect(agentSkillIds()).not.toContain(skillA.id)
    expect(agentSkillIds()).toContain(skillB.id)

    // 5. While parent disabled, disable B, then re-enable -> B raw false, effective false, absent
    await manager.setEnabled('acme-tools', false)
    agentGlobalSkillService.updateGlobalEnabled(skillB.id, false)
    expect(rawById(skillB.id)).toBe(false)
    expect(effectiveById(skillB.id)).toEqual({ fromGet: false, fromList: false })
    expect(agentSkillIds()).not.toContain(skillB.id)
    await manager.setEnabled('acme-tools', true)
    expect(rawById(skillB.id)).toBe(false)
    expect(effectiveById(skillB.id)).toEqual({ fromGet: false, fromList: false })
    expect(agentSkillIds()).not.toContain(skillB.id)

    // 6. While parent disabled, re-enable A, then re-enable parent -> A raw true, effective true, present
    await manager.setEnabled('acme-tools', false)
    agentGlobalSkillService.updateGlobalEnabled(skillA.id, true)
    expect(rawById(skillA.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: false, fromList: false })
    expect(agentSkillIds()).not.toContain(skillA.id)
    await manager.setEnabled('acme-tools', true)
    expect(rawById(skillA.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: true, fromList: true })
    expect(agentSkillIds()).toContain(skillA.id)

    // 7. Upgrade while parent disabled -> surviving skills keep raw is_enabled (A: true, B: false);
    //    newly added skill C reads effective false while disabled and effective true after re-enable
    await manager.setEnabled('acme-tools', false)
    const sourceV2 = path.join(tempRoot, 'source-pref-v2')
    createSamplePackage(sourceV2, { version: '2.0.0', extraSkill: true })
    writeFile(sourceV2, 'skills/audit/SKILL.md', '---\nname: acme-audit\ndescription: Audit Acme app\n---\n# Audit\n')
    const p2 = await manager.previewInstall({ kind: 'local_dir', target: sourceV2 }, 'win-1')
    await manager.confirmInstall(p2.previewId, 'win-1')

    const v2Skills = agentGlobalSkillService.listBySourcePluginId('acme-tools')
    const skillC = v2Skills.find((s) => s.name === 'acme-audit')!
    expect(skillC).toBeDefined()

    expect(rawById(skillA.id)).toBe(true)
    expect(rawById(skillB.id)).toBe(false)
    expect(rawById(skillC.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillC.id)).toEqual({ fromGet: false, fromList: false })
    expect(agentSkillIds()).not.toContain(skillA.id)
    expect(agentSkillIds()).not.toContain(skillB.id)
    expect(agentSkillIds()).not.toContain(skillC.id)

    await manager.setEnabled('acme-tools', true)
    expect(rawById(skillA.id)).toBe(true)
    expect(rawById(skillB.id)).toBe(false)
    expect(rawById(skillC.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: true, fromList: true })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillC.id)).toEqual({ fromGet: true, fromList: true })
    expect(agentSkillIds()).toContain(skillA.id)
    expect(agentSkillIds()).not.toContain(skillB.id)
    expect(agentSkillIds()).toContain(skillC.id)
  })

  it('preserves MCP choices across package toggles and upgrade and gates PATCH results and filtered lists by the parent', async () => {
    const install = async (version: string) => {
      const target = path.join(tempRoot, version)
      createSamplePackage(target, { version })
      const preview = await manager.previewInstall({ kind: 'local_dir', target }, 'win-1')
      await manager.confirmInstall(preview.previewId, 'win-1')
    }
    await install('1.0.0')
    const [off, on] = mcpServerService.listBySourcePluginId('acme-tools')
    const standalone = mcpServerService.create({ name: 'Local', command: 'node', type: 'stdio', isActive: true })
    const toggle = (id: string, isActive: boolean) =>
      mcpServerHandlers['/mcp-servers/:id'].PATCH({ params: { id }, query: undefined, body: { isActive } })
    await toggle(off.id, false)
    await manager.setEnabled('acme-tools', false)
    expect(await toggle(on.id, true)).toMatchObject({ isActive: false })
    expect(mcpServerService.getById(on.id).isActive).toBe(false)
    expect(mcpServerService.findByIdOrName(on.id)?.isActive).toBe(false)
    expect(mcpServerService.list({ id: on.id, isActive: true })).toMatchObject({ items: [], total: 0 })
    expect(mcpServerService.list({ id: on.id, isActive: false })).toMatchObject({ items: [{ id: on.id }], total: 1 })
    expect(mcpServerService.getById(standalone.id).isActive).toBe(true)

    refreshToolsSpy.mockClear()
    await manager.setEnabled('acme-tools', true)
    expect(mcpServerService.getById(off.id).isActive).toBe(false)
    expect(refreshToolsSpy).not.toHaveBeenCalledWith(off.id)
    expect(refreshToolsSpy).toHaveBeenCalledWith(on.id)
    await install('2.0.0')
    expect(restartServerSpy).not.toHaveBeenCalledWith(off.id, null)
    expect(restartServerSpy).toHaveBeenCalledWith(on.id, null)
    await manager.setEnabled('acme-tools', false)
    await install('3.0.0')
    BaseService.resetInstances()
    const restarted = new PluginManagerService()
    await restarted.setEnabled('acme-tools', true)
    expect(mcpServerService.getById(off.id).isActive).toBe(false)
    expect(mcpServerService.getById(on.id).isActive).toBe(true)
  })

  it('publishes committed disable before cleanup, retries failed stops and gates tools while stopping', async () => {
    const target = path.join(tempRoot, 'mcp-disable')
    createSamplePackage(target)
    const preview = await manager.previewInstall({ kind: 'local_dir', target }, 'win-1')
    await manager.confirmInstall(preview.previewId, 'win-1')
    const [first, second] = mcpServerService.listBySourcePluginId('acme-tools')
    const catalog = new McpCatalogService()
    catalogServiceOverride = catalog
    listToolsSpy.mockResolvedValue([{ name: 'search', inputSchema: { type: 'object' } }])
    await catalog.refreshTools(first.id)
    expect(catalog.listTools(first.id, { audience: 'all', includeDisabled: false })).toHaveLength(1)
    const gate = createDeferred<void>()
    const started = createDeferred<void>()
    closeConnectionsSpy.mockImplementationOnce(() => {
      started.resolve()
      return gate.promise
    })
    broadcastSpy.mockClear()
    const pending = manager.setEnabled('acme-tools', false)
    await started.promise
    try {
      expect(broadcastSpy).toHaveBeenCalledWith(
        'plugin.state_changed',
        expect.objectContaining({ id: 'acme-tools', installState: 'installed-disabled' })
      )
      expect(mcpServerService.listBySourcePluginId('acme-tools').map((s) => s.isActive)).toEqual([false, false])
      expect(catalog.listTools(first.id, { audience: 'all', includeDisabled: true })).toEqual([])
      expect(closeConnectionsSpy).toHaveBeenCalledTimes(2)
      expect(closeConnectionsSpy).toHaveBeenCalledWith(first.id)
      expect(closeConnectionsSpy).toHaveBeenCalledWith(second.id)
    } finally {
      gate.reject(new Error('temporary stop failure'))
      await pending
    }
    expect(closeConnectionsSpy.mock.calls.filter(([id]) => id === first.id)).toHaveLength(2)
    expect(closeConnectionsSpy).toHaveBeenCalledTimes(3)
  })

  it('rejects unconfirmed direct overwrites and installs initialMcpEnabled=false servers disabled', async () => {
    const sourceDir = path.join(tempRoot, 'direct-mcp-plugin')
    createSamplePackage(sourceDir, { version: '1.0.0' })

    const installed = await manager.installPackageDirect(
      { kind: 'local_dir', target: sourceDir },
      { allowUpgrade: false, initialMcpEnabled: false }
    )
    expect(installed.id).toBe('acme-tools')

    const projectedServers = mcpServerService.listBySourcePluginId('acme-tools')
    expect(projectedServers.length).toBeGreaterThanOrEqual(2)
    expect(projectedServers.every((srv) => !srv.isActive)).toBe(true)

    const projectedSkills = agentGlobalSkillService.listBySourcePluginId('acme-tools')
    expect(projectedSkills.some((s) => s.isGlobalEnabled)).toBe(true)

    const collisionDir = path.join(tempRoot, 'direct-mcp-plugin-v2')
    createSamplePackage(collisionDir, { version: '2.0.0' })
    await expect(
      manager.installPackageDirect({ kind: 'local_dir', target: collisionDir }, { allowUpgrade: false })
    ).rejects.toThrow(/already installed.*confirm/i)
    await expect(manager.installPackageDirect({ kind: 'local_dir', target: collisionDir })).rejects.toThrow(
      /already installed.*confirm/i
    )
    expect((await manager.listCatalog()).find((item) => item.id === 'acme-tools')?.version).toBe('1.0.0')
  })

  it('allows uninstallSkill only for verified 1-skill standalone wrappers and rejects expanded wrappers', async () => {
    const wrapperDir = path.join(tempRoot, 'sub-wrapper-one')
    writeFile(wrapperDir, 'SKILL.md', '---\nname: solo-writer\ndescription: Solo skill\n---\n# Solo\n')

    await manager.installPackageDirect(
      { kind: 'local_dir', target: wrapperDir },
      { pluginIdOverride: 'sub-solo-1a2b3c4d', allowUpgrade: false }
    )
    const [soloSkill] = agentGlobalSkillService.listBySourcePluginId('sub-solo-1a2b3c4d')
    expect(soloSkill).toBeDefined()

    await manager.uninstallSkill(soloSkill.id)
    expect((await manager.listCatalog()).find((item) => item.id === 'sub-solo-1a2b3c4d')).toBeUndefined()
    expect(agentGlobalSkillService.listBySourcePluginId('sub-solo-1a2b3c4d')).toEqual([])

    const expandedDir = path.join(tempRoot, 'sub-wrapper-two')
    writeFile(expandedDir, 'skills/one/SKILL.md', '---\nname: pack-one\ndescription: First skill\n---\n# One\n')
    writeFile(expandedDir, 'skills/two/SKILL.md', '---\nname: pack-two\ndescription: Second skill\n---\n# Two\n')
    await manager.installPackageDirect(
      { kind: 'local_dir', target: expandedDir },
      { pluginIdOverride: 'sub-pack-1a2b3c4d', allowUpgrade: false }
    )
    const expandedSkills = agentGlobalSkillService.listBySourcePluginId('sub-pack-1a2b3c4d')
    expect(expandedSkills).toHaveLength(2)

    await expect(manager.uninstallSkill(expandedSkills[0].id)).rejects.toThrow(/managed by plugin "sub-pack-1a2b3c4d"/i)
    expect((await manager.listCatalog()).find((item) => item.id === 'sub-pack-1a2b3c4d')).toBeDefined()

    // Ordinary bare SKILL.md package installed via preview/confirm without deterministic wrapper prefix
    const bareSkillDir = path.join(tempRoot, 'bare-formatter')
    writeFile(bareSkillDir, 'SKILL.md', '---\nname: formatter\ndescription: Format code\n---\n# Formatter\n')
    const barePreview = await manager.previewInstall({ kind: 'local_dir', target: bareSkillDir }, 'win-1')
    expect(barePreview.pluginId).toBe('formatter')
    await manager.confirmInstall(barePreview.previewId, 'win-1')
    const [formatterSkill] = agentGlobalSkillService.listBySourcePluginId('formatter')
    expect(formatterSkill).toBeDefined()
    await manager.uninstallSkill(formatterSkill.id)
    expect((await manager.listCatalog()).find((item) => item.id === 'formatter')).toBeUndefined()
    expect(agentGlobalSkillService.listBySourcePluginId('formatter')).toEqual([])

    // Real plugin.json single-skill package must still reject uninstallSkill even with 1 skill
    const realSinglePluginDir = path.join(tempRoot, 'real-single-plugin')
    writeFile(realSinglePluginDir, 'plugin.json', JSON.stringify({ name: 'real-single', version: '1.0.0' }))
    writeFile(
      realSinglePluginDir,
      'skills/only/SKILL.md',
      '---\nname: real-only\ndescription: Real plugin skill\n---\n# Only\n'
    )
    const realPreview = await manager.previewInstall({ kind: 'local_dir', target: realSinglePluginDir }, 'win-1')
    await manager.confirmInstall(realPreview.previewId, 'win-1')
    const [realSkill] = agentGlobalSkillService.listBySourcePluginId('real-single')
    expect(realSkill).toBeDefined()
    await expect(manager.uninstallSkill(realSkill.id)).rejects.toThrow(/managed by plugin "real-single"/i)
    expect((await manager.listCatalog()).find((item) => item.id === 'real-single')).toBeDefined()
  })

  it('fetches a single item via getCatalogItem without scanning other plugins', async () => {
    const sourceA = path.join(tempRoot, 'source-single-a')
    createSamplePackage(sourceA, { version: '1.0.0' })
    await manager.installPackageDirect({ kind: 'local_dir', target: sourceA })

    const builtinMod = defineServerPlugin({ id: 'builtin.single', version: '2.0.0', setup: vi.fn() })
    vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue([builtinMod])
    await registry.registerPlugin(builtinMod)

    const externalItem = await manager.getCatalogItem('acme-tools')
    expect(externalItem).toMatchObject({
      id: 'acme-tools',
      builtin: false,
      version: '1.0.0',
      display: { displayName: 'Acme Tools' }
    })
    expect(externalItem?.skills[0]?.installedSkillId).toBeTruthy()
    expect(externalItem?.mcpServers.every((s) => Boolean(s.installedServerId))).toBe(true)

    const builtinItem = await manager.getCatalogItem('builtin.single')
    expect(builtinItem).toMatchObject({
      id: 'builtin.single',
      builtin: true,
      version: '2.0.0',
      source: 'builtin'
    })

    expect(await manager.getCatalogItem('does-not-exist')).toBeNull()
  })

  it('hydrates listCatalog in batch without per-plugin DB queries or recursive skill size lstat traversal', async () => {
    const sourceA = path.join(tempRoot, 'source-batch-a')
    createSamplePackage(sourceA, { version: '1.0.0' })
    writeFile(sourceA, 'skills/lint/assets/heavy.bin', 'payload')
    await manager.installPackageDirect({ kind: 'local_dir', target: sourceA })

    const sourceB = path.join(tempRoot, 'source-batch-b')
    writeFile(sourceB, 'SKILL.md', '---\nname: Beta Helper\ndescription: Second plugin\n---\n# Beta\n')
    writeFile(sourceB, 'assets/extra.bin', 'payload')
    await manager.installPackageDirect(
      { kind: 'local_dir', target: sourceB },
      { pluginIdOverride: 'beta-helper', displayNameOverride: 'Beta Helper' }
    )

    BaseService.resetInstances()
    const coldManager = new PluginManagerService()

    const listByPluginSpy = vi.spyOn(pluginComponentService, 'listByPlugin')
    const listSkillsByPluginSpy = vi.spyOn(agentGlobalSkillService, 'listBySourcePluginId')
    const listServersByPluginSpy = vi.spyOn(mcpServerService, 'listBySourcePluginId')
    const lstatSpy = vi.spyOn(fs.promises, 'lstat')

    try {
      const catalog = await coldManager.listCatalog()
      const acme = catalog.find((item) => item.id === 'acme-tools')
      const beta = catalog.find((item) => item.id === 'beta-helper')
      expect(acme?.skills[0]?.installedSkillId).toBeTruthy()
      expect(acme?.mcpServers.every((s) => Boolean(s.installedServerId))).toBe(true)
      expect(beta?.skills[0]?.installedSkillId).toBeTruthy()

      expect(listByPluginSpy).not.toHaveBeenCalled()
      expect(listSkillsByPluginSpy).not.toHaveBeenCalled()
      expect(listServersByPluginSpy).not.toHaveBeenCalled()

      const lstatTargets = lstatSpy.mock.calls.map(([target]) => String(target))
      expect(lstatTargets.some((p) => p.endsWith('heavy.bin'))).toBe(false)
      expect(lstatTargets.some((p) => p.endsWith('extra.bin'))).toBe(false)
    } finally {
      listByPluginSpy.mockRestore()
      listSkillsByPluginSpy.mockRestore()
      listServersByPluginSpy.mockRestore()
      lstatSpy.mockRestore()
    }
  })

  it('refreshes stale projected component IDs when a warm listCatalog call waits on an in-flight upgrade lock', async () => {
    const v1Dir = path.join(tempRoot, 'source-stale-index-lock-v1')
    createSamplePackage(v1Dir, { version: '1.0.0' })
    const p1 = await manager.previewInstall({ kind: 'local_dir', target: v1Dir }, 'win-1')
    await manager.confirmInstall(p1.previewId, 'win-1')

    // Simulate a cold catalog read entering getPluginLock while the upgrade holds it.
    ;(manager as any).metadataCache.clear()

    const v2Dir = path.join(tempRoot, 'source-stale-index-lock-v2')
    createSamplePackage(v2Dir, { version: '2.0.0', extraSkill: true })
    writeFile(
      v2Dir,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          docs: {
            type: 'streamable-http',
            url: 'https://docs.acme.example/mcp'
          },
          runner: {
            command: './bin/mcp.js',
            args: ['--data', '${PLUGIN_DATA}'],
            cwd: './bin'
          },
          analytics: {
            type: 'streamable-http',
            url: 'https://analytics.acme.example/mcp'
          }
        }
      })
    )
    const p2 = await manager.previewInstall({ kind: 'local_dir', target: v2Dir }, 'win-1')

    const swapped = createDeferred<void>()
    const proceed = createDeferred<void>()
    const origPrepare = skillService.preparePluginSkillsSync.bind(skillService)
    const prepareSpy = vi
      .spyOn(skillService, 'preparePluginSkillsSync')
      .mockImplementationOnce(async (pluginId, desired, enabled, options) => {
        swapped.resolve(undefined)
        await proceed.promise
        return origPrepare(pluginId, desired, enabled, options)
      })

    try {
      const confirmPromise = manager.confirmInstall(p2.previewId, 'win-1')
      await swapped.promise

      let catalogSettled = false
      const catalogPromise = manager.listCatalog().then((res) => {
        catalogSettled = true
        return res
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(catalogSettled).toBe(false)

      proceed.resolve(undefined)
      await confirmPromise

      const catalog = await catalogPromise
      const entry = catalog.find((item) => item.id === 'acme-tools')
      const dbSkills = agentGlobalSkillService.listBySourcePluginId('acme-tools')
      const dbServers = mcpServerService.listBySourcePluginId('acme-tools')

      expect(entry?.version).toBe('2.0.0')
      expect(entry?.skills.map((s) => s.id)).toEqual(expect.arrayContaining(['lint', 'deploy']))
      expect(entry?.skills.every((s) => Boolean(s.installedSkillId))).toBe(true)
      expect(entry?.skills.map((s) => s.installedSkillId)).toEqual(expect.arrayContaining(dbSkills.map((s) => s.id)))
      expect(entry?.mcpServers.map((s) => s.key)).toEqual(expect.arrayContaining(['docs', 'runner', 'analytics']))
      expect(entry?.mcpServers.every((s) => Boolean(s.installedServerId))).toBe(true)
      expect(entry?.mcpServers.map((s) => s.installedServerId)).toEqual(
        expect.arrayContaining(dbServers.map((s) => s.id))
      )
    } finally {
      prepareSpy.mockRestore()
    }
  })

  it('refreshes stale projected component IDs on cold parse when a queued plugin upgrades mid-listCatalog', async () => {
    for (let i = 1; i <= 6; i++) {
      const fillerId = `batch-filler-${i}`
      const fillerDir = path.join(tempRoot, `source-${fillerId}`)
      writeFile(fillerDir, 'plugin.json', JSON.stringify({ name: fillerId, version: '1.0.0' }))
      writeFile(fillerDir, 'skills/ping/SKILL.md', `---\nname: ${fillerId}-ping\ndescription: Filler\n---\n# Ping\n`)
      await manager.installPackageDirect({ kind: 'local_dir', target: fillerDir })
    }

    const targetId = 'z-midbatch-upgrade'
    const v1Dir = path.join(tempRoot, 'source-z-v1')
    writeFile(
      v1Dir,
      'plugin.json',
      JSON.stringify({ name: targetId, version: '1.0.0', description: 'Mid-batch upgrade test' })
    )
    writeFile(
      v1Dir,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          primary: { type: 'streamable-http', url: 'https://primary.acme.example/mcp' }
        }
      })
    )
    await manager.installPackageDirect({ kind: 'local_dir', target: v1Dir })

    const v2Dir = path.join(tempRoot, 'source-z-v2')
    writeFile(
      v2Dir,
      'plugin.json',
      JSON.stringify({ name: targetId, version: '2.0.0', description: 'Mid-batch upgrade test' })
    )
    writeFile(v2Dir, 'skills/new-skill/SKILL.md', '---\nname: new-skill\ndescription: Added in v2\n---\n# New\n')
    writeFile(
      v2Dir,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          primary: { type: 'streamable-http', url: 'https://primary.acme.example/mcp' },
          secondary: { type: 'streamable-http', url: 'https://secondary.acme.example/mcp' }
        }
      })
    )

    BaseService.resetInstances()
    const coldManager = new PluginManagerService()

    const allFillersStarted = createDeferred<void>()
    const releaseFillers = createDeferred<void>()
    const origRealpath = fs.promises.realpath.bind(fs.promises)
    const seenFillers = new Set<string>()
    const realpathSpy = vi.spyOn(fs.promises, 'realpath').mockImplementation(async (targetPath, options) => {
      const base = path.basename(String(targetPath))
      if (base.startsWith('batch-filler-') && !seenFillers.has(base)) {
        seenFillers.add(base)
        if (seenFillers.size === 6) {
          allFillersStarted.resolve(undefined)
        }
        await releaseFillers.promise
      }
      return origRealpath(targetPath, options)
    })

    try {
      const catalogPromise = coldManager.listCatalog()
      await allFillersStarted.promise

      // Upgrade the 7th plugin before any worker dequeues it; coldManager's lock is never contended.
      await manager.installPackageDirect({ kind: 'local_dir', target: v2Dir }, { allowUpgrade: true })

      releaseFillers.resolve(undefined)
      const catalog = await catalogPromise
      const entry = catalog.find((item) => item.id === targetId)
      const dbSkills = agentGlobalSkillService.listBySourcePluginId(targetId)
      const dbServers = mcpServerService.listBySourcePluginId(targetId)

      expect(entry?.version).toBe('2.0.0')
      expect(entry?.skills.map((s) => s.id)).toEqual(['new-skill'])
      expect(entry?.skills.every((s) => Boolean(s.installedSkillId))).toBe(true)
      expect(entry?.skills.map((s) => s.installedSkillId)).toEqual(dbSkills.map((s) => s.id))
      expect(entry?.mcpServers.map((s) => s.key)).toEqual(expect.arrayContaining(['primary', 'secondary']))
      expect(entry?.mcpServers.every((s) => Boolean(s.installedServerId))).toBe(true)
      expect(entry?.mcpServers.map((s) => s.installedServerId)).toEqual(
        expect.arrayContaining(dbServers.map((s) => s.id))
      )
    } finally {
      releaseFillers.resolve(undefined)
      realpathSpy.mockRestore()
    }
  })

  it('surfaces package MCP env (excluding injected roots) and remote headers in install previews', async () => {
    const platformKey = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const zip = new JSZip()
    zip.file(
      'manifest.json',
      JSON.stringify({
        manifest_version: '0.3',
        name: 'preview-env-mcpb',
        version: '1.0.0',
        server: {
          type: 'node',
          entry_point: 'server.js',
          mcp_config: {
            command: 'node',
            args: ['server.js'],
            env: { BASE_FLAG: 'base-val' },
            platform_overrides: {
              [platformKey]: {
                command: 'node',
                args: ['platform.js'],
                env: { PLATFORM_OVERRIDE: 'active-val' }
              }
            }
          }
        }
      })
    )
    zip.file('server.js', 'console.log("ok")')
    zip.file('platform.js', 'console.log("platform")')
    const archiveBuffer = Uint8Array.from(await zip.generateAsync({ type: 'nodebuffer' })).buffer

    const archivePreview = await manager.previewInstallArchiveBuffer(archiveBuffer, 'preview-env.mcpb', 'win-1')
    expect(archivePreview.mcpServers).toEqual([
      expect.objectContaining({
        command: 'node',
        args: ['platform.js'],
        env: { BASE_FLAG: 'base-val', PLATFORM_OVERRIDE: 'active-val' }
      })
    ])
    expect(archivePreview.mcpServers[0]?.env).not.toHaveProperty('PLUGIN_ROOT')
    expect(archivePreview.mcpServers[0]?.env).not.toHaveProperty('PLUGIN_DATA')

    const remoteDir = path.join(tempRoot, 'preview-headers-plugin')
    writeFile(remoteDir, 'plugin.json', JSON.stringify({ name: 'preview-headers', version: '1.0.0' }))
    writeFile(
      remoteDir,
      'mcp.json',
      JSON.stringify({
        mcpServers: {
          docs: {
            type: 'streamable-http',
            url: 'https://docs.acme.example/mcp',
            headers: { Authorization: 'Bearer preview-token' }
          }
        }
      })
    )

    const localPreview = await manager.previewInstall({ kind: 'local_dir', target: remoteDir }, 'win-1')
    expect(localPreview.mcpServers).toEqual([
      expect.objectContaining({
        key: 'docs',
        baseUrl: 'https://docs.acme.example/mcp',
        headers: { Authorization: 'Bearer preview-token' }
      })
    ])
  })
})
