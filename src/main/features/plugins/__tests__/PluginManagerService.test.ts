import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { BaseService } from '@main/core/lifecycle'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'

import { PluginManagerService } from '../PluginManagerService'

function writeFile(baseDir: string, relPath: string, content: string): void {
  const full = path.join(baseDir, relPath)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content, 'utf-8')
}

function createSamplePackage(
  rootDir: string,
  options?: { version?: string; extraSkill?: boolean; dropFirstSkill?: boolean }
): void {
  writeFile(
    rootDir,
    'plugin.json',
    JSON.stringify({
      name: 'acme-tools',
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
  setupTestDatabase()
  let tempRoot: string
  let manager: PluginManagerService
  let registry: PluginRegistryService
  let stopServerSpy: ReturnType<typeof vi.fn>
  let removeServerSpy: ReturnType<typeof vi.fn>
  let clearToolsCacheSpy: ReturnType<typeof vi.fn>
  let broadcastSpy: ReturnType<typeof vi.fn>
  let persistStore: Record<string, Record<string, { value: unknown; expiresAt?: number }>>

  beforeEach(async () => {
    BaseService.resetInstances()
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-manager-test-'))
    persistStore = {}
    stopServerSpy = vi.fn().mockResolvedValue(undefined)
    removeServerSpy = vi.fn(async (id: string) => {
      mcpServerService.delete(id)
    })
    clearToolsCacheSpy = vi.fn()
    broadcastSpy = vi.fn()

    registry = new PluginRegistryService()
    manager = new PluginManagerService()

    const container = application.getContainer()
    const resolveService = (name: string) => {
      if (name === 'PluginRegistryService') return registry
      if (name === 'PluginManagerService') return manager
      if (name === 'McpRuntimeService') {
        return { stopServer: stopServerSpy, removeServer: removeServerSpy }
      }
      if (name === 'McpCatalogService') {
        return { clearSharedToolsCache: clearToolsCacheSpy }
      }
      if (name === 'IpcApiService') {
        return { broadcast: broadcastSpy }
      }
      if (name === 'CacheService') {
        return {
          getPersist: (key: string) => (key === 'plugin.persist_cache' ? persistStore : undefined),
          setPersist: (key: string, val: typeof persistStore) => {
            if (key === 'plugin.persist_cache') persistStore = val
          }
        }
      }
      if (name === 'PreferenceService') {
        return {
          get: (key: string) => {
            if (key === 'agent.skills.external_export.enabled') return false
            if (key === 'feature.plugins.disabled_ids') return []
            return undefined
          },
          set: vi.fn()
        }
      }
      return container.get(name)
    }

    vi.spyOn(application, 'get').mockImplementation((name: string) => resolveService(name) as any)
    vi.spyOn(application, 'getOptional').mockImplementation((name: string) => resolveService(name) as any)
    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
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

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tempRoot, { recursive: true, force: true })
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

    // DB row exists and staging dir is cleaned up
    const dbRow = pluginInstallationService.getById('acme-tools')
    expect(dbRow).not.toBeNull()
    expect(dbRow?.version).toBe('1.0.0')
    expect(fs.existsSync(path.join(tempRoot, 'staging', preview.previewId))).toBe(false)

    // Projected Skill exists with sourcePluginId and enabled state
    const projectedSkills = agentGlobalSkillService.listBySourcePluginId('acme-tools')
    expect(projectedSkills).toHaveLength(1)
    expect(projectedSkills[0]).toMatchObject({
      source: 'plugin',
      sourcePluginId: 'acme-tools',
      isGlobalEnabled: true
    })

    // Projected MCP servers point at FINAL installed packagePath & pluginDataDir (not staging)
    const projectedMcps = mcpServerService.listBySourcePluginId('acme-tools')
    expect(projectedMcps).toHaveLength(2)
    const stdioServer = projectedMcps.find((s) => s.type === 'stdio')!
    const expectedPkgDir = fs.realpathSync(path.join(tempRoot, 'packages', 'acme-tools'))
    const expectedDataDir = path.join(tempRoot, 'plugin-data', 'acme-tools')
    expect(stdioServer.installSource).toBe('plugin')
    expect(stdioServer.sourcePluginId).toBe('acme-tools')
    expect(stdioServer.isActive).toBe(true)
    expect(stdioServer.cwd).toBe(path.join(expectedPkgDir, 'bin'))
    expect(stdioServer.env?.PLUGIN_ROOT).toBe(expectedPkgDir)
    expect(stdioServer.env?.PLUGIN_DATA).toBe(expectedDataDir)
    expect(stdioServer.args).toEqual(['--data', expectedDataDir])

    // 3. Disable cascades to projected skills and MCP servers
    await manager.setEnabled('acme-tools', false)
    expect(pluginInstallationService.getById('acme-tools')?.installState).toBe('installed-disabled')
    expect(agentGlobalSkillService.listBySourcePluginId('acme-tools')[0].isGlobalEnabled).toBe(false)
    expect(mcpServerService.listBySourcePluginId('acme-tools').every((s) => !s.isActive)).toBe(true)
    expect(stopServerSpy).toHaveBeenCalledTimes(2)

    // 4. Upgrade preserves disabled state, adds new skill, removes stale skill
    const sourcePkgV2 = path.join(tempRoot, 'source-acme-v2')
    createSamplePackage(sourcePkgV2, { version: '1.1.0', extraSkill: true, dropFirstSkill: true })
    const upgradePreview = await manager.previewInstall({ kind: 'local_dir', target: sourcePkgV2 }, 'win-1')
    expect(upgradePreview.isUpgrade).toBe(true)
    expect(upgradePreview.existingVersion).toBe('1.0.0')
    const upgraded = await manager.confirmInstall(upgradePreview.previewId, 'win-1')
    expect(upgraded.version).toBe('1.1.0')
    expect(upgraded.installState).toBe('installed-disabled')
    const upgradedSkills = agentGlobalSkillService.listBySourcePluginId('acme-tools')
    expect(upgradedSkills.map((s) => s.name)).toEqual(['acme-deploy'])
    expect(upgradedSkills[0].isGlobalEnabled).toBe(false)

    // 5. Clear Data purges plugin_kv & data dir while preserving packages/ and user-assets/
    pluginStorageService.setKv('acme-tools', 'state.key', 'value')
    writeFile(path.join(tempRoot, 'plugin-data', 'acme-tools'), 'state.json', '{}')
    writeFile(path.join(tempRoot, 'user-assets', 'acme-tools'), 'export.txt', 'keep me')
    await manager.clearData('acme-tools')
    expect(pluginStorageService.getKv('acme-tools', 'state.key')).toBeUndefined()
    expect(fs.existsSync(path.join(tempRoot, 'plugin-data', 'acme-tools'))).toBe(false)
    expect(fs.existsSync(path.join(tempRoot, 'packages', 'acme-tools', 'plugin.json'))).toBe(true)
    expect(fs.existsSync(path.join(tempRoot, 'user-assets', 'acme-tools', 'export.txt'))).toBe(true)

    // 6. Uninstall removes DB row, skills, MCP servers, and package dir
    await manager.uninstall('acme-tools')
    expect(pluginInstallationService.getById('acme-tools')).toBeNull()
    expect(agentGlobalSkillService.listBySourcePluginId('acme-tools')).toHaveLength(0)
    expect(mcpServerService.listBySourcePluginId('acme-tools')).toHaveLength(0)
    expect(fs.existsSync(path.join(tempRoot, 'packages', 'acme-tools'))).toBe(false)
    expect(removeServerSpy).toHaveBeenCalledTimes(2)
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
})
