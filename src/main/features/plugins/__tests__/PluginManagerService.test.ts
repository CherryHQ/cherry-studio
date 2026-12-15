import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { sql } from 'drizzle-orm'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { SandboxManager } from '@cherrystudio/sandbox'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentMcpServerTable } from '@data/db/schemas/assistantRelations'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { McpCatalogService } from '@main/ai/mcp/McpCatalogService'
import { skillService } from '@main/ai/skills/SkillService'
import { BaseService } from '@main/core/lifecycle'
import { pluginHandlers } from '@main/ipc/handlers/plugin'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { PluginHostService } from '@main/services/plugins/runtime/PluginHostService'
import { mintVerifiedCaller } from '@main/services/plugins/runtime/types'
import { ensureSandboxPluginBundle } from '@main/services/plugins/sandboxEntries/__tests__/ensureSandboxPluginBundle'
import { createScopedProxyDispatcher } from '@main/services/proxy/NodeProxyBackend'
import { SandboxService } from '@main/services/SandboxService'
import { resolvePluginSkillFolderName } from '@main/utils/skillNaming'
import type { McpServer } from '@shared/data/types/mcpServer'
import { IpcErrorCode } from '@shared/ipc/errors/IpcError'

import { PluginManagerService } from '../PluginManagerService'
import { syncPluginSkillsProjection } from '../projection/skillProjector'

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
  const dbh = setupTestDatabase()
  let tempRoot: string
  let manager: PluginManagerService
  let registry: PluginRegistryService
  let stopServerSpy: ReturnType<typeof vi.fn>
  let removeServerSpy: ReturnType<typeof vi.fn>
  let cleanupRemovedServerSpy: ReturnType<typeof vi.fn>
  let restartServerSpy: ReturnType<typeof vi.fn>
  let refreshToolsSpy: ReturnType<typeof vi.fn>
  let listToolsWithContextSpy: ReturnType<typeof vi.fn>
  let setServerStatusSpy: ReturnType<typeof vi.fn>
  let catalogServiceOverride: McpCatalogService | null
  let sharedCache: Map<string, unknown>
  let volatileCache: Map<string, unknown>
  let broadcastSpy: ReturnType<typeof vi.fn>
  let persistStore: Record<string, Record<string, { value: unknown; expiresAt?: number }>>

  beforeEach(async () => {
    BaseService.resetInstances()
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-manager-test-'))
    persistStore = {}
    sharedCache = new Map()
    volatileCache = new Map()
    catalogServiceOverride = null
    stopServerSpy = vi.fn().mockResolvedValue(undefined)
    removeServerSpy = vi.fn(async (id: string) => {
      mcpServerService.delete(id)
    })
    cleanupRemovedServerSpy = vi.fn().mockResolvedValue(undefined)
    restartServerSpy = vi.fn().mockResolvedValue(undefined)
    refreshToolsSpy = vi.fn().mockResolvedValue(undefined)
    listToolsWithContextSpy = vi.fn().mockResolvedValue([])
    setServerStatusSpy = vi.fn((serverId: string, state: string, error?: unknown) => {
      sharedCache.set(`mcp.status.${serverId}`, {
        state,
        lastCheckedAt: Date.now(),
        ...(error ? { error: error instanceof Error ? error.message : String(error) } : {})
      })
    })
    broadcastSpy = vi.fn()

    registry = new PluginRegistryService()
    manager = new PluginManagerService()

    const container = application.getContainer()
    const resolveService = (name: string) => {
      if (name === 'PluginRegistryService') return registry
      if (name === 'PluginManagerService') return manager
      if (name === 'McpRuntimeService') {
        return {
          stopServer: stopServerSpy,
          restartServer: restartServerSpy,
          removeServer: removeServerSpy,
          cleanupRemovedServer: cleanupRemovedServerSpy,
          listToolsWithContext: listToolsWithContextSpy,
          setServerStatus: setServerStatusSpy
        }
      }
      if (name === 'McpCatalogService') {
        return catalogServiceOverride ?? { refreshTools: refreshToolsSpy }
      }
      if (name === 'IpcApiService') {
        return { broadcast: broadcastSpy }
      }
      if (name === 'CacheService') {
        return {
          has: (key: string) => volatileCache.has(key),
          get: (key: string) => volatileCache.get(key),
          set: (key: string, val: unknown) => {
            volatileCache.set(key, val)
          },
          delete: (key: string) => volatileCache.delete(key),
          getShared: (key: string) => sharedCache.get(key),
          setShared: (key: string, val: unknown) => {
            sharedCache.set(key, val)
          },
          deleteShared: (key: string) => sharedCache.delete(key),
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
    vi.spyOn(application, 'getOptional').mockImplementation((name: string) => {
      throw new Error(`[ServiceContainer] Service '${name}' is not conditional — use get('${name}').`)
    })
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
    expect(removeServerSpy).toHaveBeenCalledTimes(2)
    expect((await manager.listCatalog()).some((entry) => entry.id === 'acme-tools')).toBe(false)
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
      syncPluginSkillsProjection(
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
    expect(remoteBefore?.headers).toEqual({ Authorization: 'Bearer secret-v1-token' })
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

  it('preserves populated PluginsRuntime shared state when clearing data or uninstalling plugins named storage or packages (inv_bc8df4dcae9acb20#f1)', async () => {
    const runtimeDir = path.join(tempRoot, 'PluginsRuntime')
    writeFile(runtimeDir, 'custom-ca-bundle.pem', '---KEEP-CA---')
    writeFile(runtimeDir, 'state.bin', 'important-shared-runtime-data')

    const baseGetPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.plugins.runtime') {
        return filename ? path.join(runtimeDir, filename) : runtimeDir
      }
      return baseGetPath(key as any, filename)
    })

    for (const id of ['storage', 'packages']) {
      const srcDir = path.join(tempRoot, `src-${id}`)
      writeFile(srcDir, 'plugin.json', JSON.stringify({ name: id, version: '1.0.0' }))
      writeFile(srcDir, 'skills/hello/SKILL.md', `---\nname: ${id}-skill\ndescription: demo\n---\n# ${id}\n`)

      const preview = await manager.previewInstall({ kind: 'local_dir', target: srcDir }, 'win-1')
      await manager.confirmInstall(preview.previewId, 'win-1')

      writeFile(path.join(tempRoot, 'plugin-data', id), 'private.txt', 'delete-me')
      await manager.clearData(id)
      expect(fs.existsSync(path.join(tempRoot, 'plugin-data', id, 'private.txt'))).toBe(false)
      expect(fs.readFileSync(path.join(runtimeDir, 'custom-ca-bundle.pem'), 'utf8')).toBe('---KEEP-CA---')
      expect(fs.readFileSync(path.join(runtimeDir, 'state.bin'), 'utf8')).toBe('important-shared-runtime-data')

      await manager.uninstall(id)
      expect(fs.readFileSync(path.join(runtimeDir, 'custom-ca-bundle.pem'), 'utf8')).toBe('---KEEP-CA---')
      expect(fs.readFileSync(path.join(runtimeDir, 'state.bin'), 'utf8')).toBe('important-shared-runtime-data')
    }
  })

  it.skipIf(!new SandboxManager().getHostSupport().supported)(
    'discovers installed server plugins on install and restart, routes production RPC, and reconciles disable/upgrade/uninstall (inv_c2dce91da60904ae#f1)',
    async () => {
      ensureSandboxPluginBundle()
      await manager._doStop()
      await registry._doStop()
      BaseService.resetInstances()

      const pkgV1 = path.join(tempRoot, 'server-plugin-v1')
      writeFile(
        pkgV1,
        'plugin.json',
        JSON.stringify({
          name: 'prod-server-demo',
          version: '1.0.0',
          extensions: {
            'com.cherryai.studio': {
              displayName: 'Prod Server Demo',
              entry: { server: './com.cherryai.studio/server/index.mjs' }
            }
          }
        })
      )
      writeFile(
        pkgV1,
        'com.cherryai.studio/server/index.mjs',
        `
import { defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = {
  info: oc.input(anySchema),
  putKv: oc.input(anySchema),
  getKv: oc.input(anySchema)
}
export default defineServerPlugin({
  id: 'prod-server-demo',
  setup(ctx) {
    const osContract = implement(contract).$context()
    ctx.registerRpcRouter(osContract.router({
      info: osContract.info.handler(async ({ context }) => ({
        version: ctx.version,
        gen: context.generation
      })),
      putKv: osContract.putKv.handler(async ({ input }) => {
        await ctx.storage.kv.set(input.key, input.value)
        return { ok: true }
      }),
      getKv: osContract.getKv.handler(async ({ input }) => {
        return (await ctx.storage.kv.get(input.key)) ?? null
      })
    }))
  }
})
`
      )

      const container = application.getContainer()
      const bundleDir = fs.realpathSync(path.resolve('out/sandbox-plugin'))
      const realTempRoot = fs.realpathSync(tempRoot)
      const sandboxTemp = path.join(realTempRoot, 'sandbox-tmp')
      const runtimeDir = path.join(realTempRoot, 'PluginsRuntime')
      const packagesRoot = path.join(realTempRoot, 'PluginsPackages')
      fs.mkdirSync(sandboxTemp, { recursive: true })
      fs.mkdirSync(runtimeDir, { recursive: true })
      fs.mkdirSync(packagesRoot, { recursive: true })

      let activeSandbox!: SandboxService
      let activeHost!: PluginHostService
      let activeRegistry!: PluginRegistryService
      let activeManager!: PluginManagerService

      vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'app.exe_file'
            ? fs.realpathSync(process.execPath)
            : key === 'app.sandbox_plugin.dir'
              ? bundleDir
              : key === 'feature.sandbox.temp'
                ? sandboxTemp
                : key === 'feature.plugins.packages'
                  ? packagesRoot
                  : key === 'feature.plugins.runtime'
                    ? runtimeDir
                    : key === 'feature.plugins.staging'
                      ? path.join(realTempRoot, 'staging')
                      : key === 'feature.plugins.data'
                        ? path.join(realTempRoot, 'plugin-data')
                        : key === 'feature.plugins.cache'
                          ? path.join(realTempRoot, 'plugin-cache')
                          : key === 'feature.plugins.user_assets'
                            ? path.join(realTempRoot, 'user-assets')
                            : path.join(realTempRoot, key)
        return filename ? path.join(base, filename) : base
      })

      vi.spyOn(application, 'get').mockImplementation((name: string) => {
        if (name === 'SandboxService') return activeSandbox
        if (name === 'PluginHostService') return activeHost
        if (name === 'PluginRegistryService') return activeRegistry
        if (name === 'PluginManagerService') return activeManager
        if (name === 'McpRuntimeService') {
          return {
            stopServer: stopServerSpy,
            removeServer: removeServerSpy,
            cleanupRemovedServer: cleanupRemovedServerSpy
          } as any
        }
        if (name === 'McpCatalogService') return { refreshTools: refreshToolsSpy } as any
        if (name === 'IpcApiService') return { broadcast: broadcastSpy } as any
        if (name === 'CacheService') {
          return {
            getPersist: (k: string) => (k === 'plugin.persist_cache' ? persistStore : undefined),
            setPersist: (k: string, val: typeof persistStore) => {
              if (k === 'plugin.persist_cache') persistStore = val
            }
          } as any
        }
        if (name === 'PreferenceService') {
          return {
            get: (k: string) => (k === 'feature.plugins.disabled_ids' ? [] : undefined),
            set: vi.fn()
          } as any
        }
        return container.get(name)
      })

      const bootStack = async () => {
        activeSandbox = new SandboxService()
        activeHost = new PluginHostService({
          sandboxService: activeSandbox,
          proxyService: {
            appliedProxyKey: 'direct||',
            createScopedDispatcher: (opts) =>
              createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
            resolveActiveUpstreamProxyUrl: async () => undefined
          },
          pluginsRoot: packagesRoot,
          sandboxPluginDir: bundleDir,
          storageDir: runtimeDir
        })
        activeRegistry = new PluginRegistryService({ hostService: activeHost })
        activeManager = new PluginManagerService()
        await activeSandbox._doInit()
        await activeHost._doInit()
        await activeRegistry._doInit()
        await activeManager._doInit()
      }

      const stopStack = async () => {
        await activeManager._doStop()
        await activeRegistry._doStop()
        await activeHost._doStop()
        await activeSandbox._doStop()
        BaseService.resetInstances()
      }

      try {
        await bootStack()

        // 1. Install v1 through production PluginManagerService entrypoints -> registered dormant with 0 workers
        const preview1 = await activeManager.previewInstall({ kind: 'local_dir', target: pkgV1 }, 'win-1')
        const installed1 = await activeManager.confirmInstall(preview1.previewId, 'win-1', {
          approvedPermissions: preview1.serverGrants?.requestedPermissions ?? [],
          approvedNetworkHosts: preview1.serverGrants?.requestedNetworkHosts ?? []
        })
        expect(installed1.runtimeState).toBe('dormant')
        expect(activeHost.getSandboxStatus().bucket1Running).toBe(false)
        expect((await activeManager.listCatalog()).filter((i) => i.id === 'prod-server-demo')).toHaveLength(1)

        // 2. Simulate full app restart -> onReady() discovers installed server plugin as dormant, and first IPC RPC spawns it
        await stopStack()
        await bootStack()

        expect(activeRegistry.getPlugin('prod-server-demo')).toMatchObject({
          id: 'prod-server-demo',
          version: '1.0.0',
          builtin: false,
          installState: 'installed-enabled',
          runtimeState: 'dormant'
        })
        expect(activeHost.getSandboxStatus().bucket1Running).toBe(false)

        const rpcContext = {
          senderId: 'win-1',
          signal: new AbortController().signal
        } as any
        const firstRpc = await pluginHandlers['plugin.rpc.call'](
          { pluginId: 'prod-server-demo', path: ['info'], input: {} },
          rpcContext
        )
        expect(firstRpc).toEqual({
          ok: true,
          data: { version: '1.0.0', gen: 1 }
        })
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'prod-server-demo', path: ['putKv'], input: { key: 'persisted', value: 'yes' } },
            rpcContext
          )
        ).toEqual({ ok: true, data: { ok: true } })

        // 3. Disable stops worker and blocks RPC; re-enable returns dormant without eager launch until next RPC
        const disabledSummary = await activeManager.setEnabled('prod-server-demo', false)
        expect(disabledSummary).toMatchObject({ installState: 'installed-disabled', runtimeState: 'disposed' })
        const deniedWhileDisabled = await pluginHandlers['plugin.rpc.call'](
          { pluginId: 'prod-server-demo', path: ['info'], input: {} },
          rpcContext
        )
        expect(deniedWhileDisabled.ok).toBe(false)

        const reenabledSummary = await activeManager.setEnabled('prod-server-demo', true)
        expect(reenabledSummary).toMatchObject({ installState: 'installed-enabled', runtimeState: 'dormant' })
        expect(activeHost.getSandboxStatus().bucket1WorkerCount).toBe(0)

        // 4. Upgrade to v2 via previewInstall/confirmInstall updates registry & worker
        const pkgV2 = path.join(tempRoot, 'server-plugin-v2')
        fs.cpSync(pkgV1, pkgV2, { recursive: true })
        writeFile(
          pkgV2,
          'plugin.json',
          JSON.stringify({
            name: 'prod-server-demo',
            version: '2.0.0',
            extensions: {
              'com.cherryai.studio': {
                displayName: 'Prod Server Demo',
                entry: { server: './com.cherryai.studio/server/index.mjs' }
              }
            }
          })
        )
        const preview2 = await activeManager.previewInstall({ kind: 'local_dir', target: pkgV2 }, 'win-1')
        expect(preview2.isUpgrade).toBe(true)
        const upgraded2 = await activeManager.confirmInstall(preview2.previewId, 'win-1')
        expect(upgraded2.version).toBe('2.0.0')

        const postUpgradeRpc = await pluginHandlers['plugin.rpc.call'](
          { pluginId: 'prod-server-demo', path: ['info'], input: {} },
          rpcContext
        )
        expect(postUpgradeRpc).toEqual({
          ok: true,
          data: { version: '2.0.0', gen: expect.any(Number) }
        })

        // 5. Clear data and uninstall purge runtime, storage, and DB state cleanly
        await activeManager.clearData('prod-server-demo')
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'prod-server-demo', path: ['getKv'], input: { key: 'persisted' } },
            rpcContext
          )
        ).toEqual({ ok: true, data: null })

        await activeManager.uninstall('prod-server-demo')
        expect(activeRegistry.hasPlugin('prod-server-demo')).toBe(false)
        expect(pluginInstallationService.getById('prod-server-demo')).toBeNull()
        expect(fs.existsSync(path.join(packagesRoot, 'prod-server-demo'))).toBe(false)
      } finally {
        await stopStack().catch(() => undefined)
      }
    }
  )

  it.skipIf(!new SandboxManager().getHostSupport().supported)(
    'persists schema-validated grants, blocks silent upgrade escalation and disk tampering, and enforces immediate revocation',
    async () => {
      ensureSandboxPluginBundle()
      await manager._doStop()
      await registry._doStop()
      BaseService.resetInstances()

      const pkgV1 = path.join(tempRoot, 'grants-plugin-v1')
      writeFile(
        pkgV1,
        'plugin.json',
        JSON.stringify({
          name: 'grants-demo',
          version: '1.0.0',
          extensions: {
            'com.cherryai.studio': {
              displayName: 'Grants Demo',
              entry: { server: './server.mjs' },
              permissions: ['cap.cache.get', 'cap.cache.set']
            }
          }
        })
      )
      writeFile(
        pkgV1,
        'server.mjs',
        `
import { defineSandboxedServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = {
  setCache: oc.input(anySchema),
  putKv: oc.input(anySchema),
  tryFetch: oc.input(anySchema)
}
export default defineSandboxedServerPlugin({
  id: 'grants-demo',
  setup(ctx) {
    const osContract = implement(contract).$context()
    ctx.registerRpcRouter(osContract.router({
      setCache: osContract.setCache.handler(async ({ input }) => {
        await ctx.memoryCache.set('k', input.v)
        return { ok: true }
      }),
      putKv: osContract.putKv.handler(async ({ input }) => {
        await ctx.storage.kv.set('k', input.v)
        return { ok: true }
      }),
      tryFetch: osContract.tryFetch.handler(async ({ input }) => {
        const res = await ctx.network.fetch(input.url)
        return { status: res.status }
      })
    }))
  }
})
`
      )

      const container = application.getContainer()
      const bundleDir = fs.realpathSync(path.resolve('out/sandbox-plugin'))
      const realTempRoot = fs.realpathSync(tempRoot)
      const sandboxTemp = path.join(realTempRoot, 'sandbox-tmp-grants')
      const runtimeDir = path.join(realTempRoot, 'PluginsRuntimeGrants')
      const packagesRoot = path.join(realTempRoot, 'PluginsPackagesGrants')
      fs.mkdirSync(sandboxTemp, { recursive: true })
      fs.mkdirSync(runtimeDir, { recursive: true })
      fs.mkdirSync(packagesRoot, { recursive: true })

      let activeSandbox!: SandboxService
      let activeHost!: PluginHostService
      let activeRegistry!: PluginRegistryService
      let activeManager!: PluginManagerService

      vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'app.exe_file'
            ? fs.realpathSync(process.execPath)
            : key === 'app.sandbox_plugin.dir'
              ? bundleDir
              : key === 'feature.sandbox.temp'
                ? sandboxTemp
                : key === 'feature.plugins.packages'
                  ? packagesRoot
                  : key === 'feature.plugins.runtime'
                    ? runtimeDir
                    : key === 'feature.plugins.staging'
                      ? path.join(realTempRoot, 'staging-grants')
                      : key === 'feature.plugins.data'
                        ? path.join(realTempRoot, 'plugin-data-grants')
                        : key === 'feature.plugins.cache'
                          ? path.join(realTempRoot, 'plugin-cache-grants')
                          : key === 'feature.plugins.user_assets'
                            ? path.join(realTempRoot, 'user-assets-grants')
                            : path.join(realTempRoot, key)
        return filename ? path.join(base, filename) : base
      })

      vi.spyOn(application, 'get').mockImplementation((name: string) => {
        if (name === 'SandboxService') return activeSandbox
        if (name === 'PluginHostService') return activeHost
        if (name === 'PluginRegistryService') return activeRegistry
        if (name === 'PluginManagerService') return activeManager
        if (name === 'McpRuntimeService') {
          return {
            stopServer: stopServerSpy,
            removeServer: removeServerSpy,
            cleanupRemovedServer: cleanupRemovedServerSpy
          } as any
        }
        if (name === 'McpCatalogService') return { refreshTools: refreshToolsSpy } as any
        if (name === 'IpcApiService') return { broadcast: broadcastSpy } as any
        if (name === 'CacheService') {
          return {
            getPersist: (k: string) => (k === 'plugin.persist_cache' ? persistStore : undefined),
            setPersist: (k: string, val: typeof persistStore) => {
              if (k === 'plugin.persist_cache') persistStore = val
            }
          } as any
        }
        if (name === 'PreferenceService') {
          return {
            get: (k: string) => (k === 'feature.plugins.disabled_ids' ? [] : undefined),
            set: vi.fn()
          } as any
        }
        return container.get(name)
      })

      const bootStack = async () => {
        activeSandbox = new SandboxService()
        activeHost = new PluginHostService({
          sandboxService: activeSandbox,
          proxyService: {
            appliedProxyKey: 'direct||',
            createScopedDispatcher: (opts) =>
              createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
            resolveActiveUpstreamProxyUrl: async () => undefined
          },
          pluginsRoot: packagesRoot,
          sandboxPluginDir: bundleDir,
          storageDir: runtimeDir
        })
        activeRegistry = new PluginRegistryService({ hostService: activeHost })
        activeManager = new PluginManagerService()
        await activeSandbox._doInit()
        await activeHost._doInit()
        await activeRegistry._doInit()
        await activeManager._doInit()
      }

      const stopStack = async () => {
        await activeManager._doStop()
        await activeRegistry._doStop()
        await activeHost._doStop()
        await activeSandbox._doStop()
        BaseService.resetInstances()
      }

      const rpcContext = { senderId: 'win-1', signal: new AbortController().signal } as any

      try {
        await bootStack()

        // 1. Fresh install with omitted grant options fails closed without granting server capabilities
        const preview0 = await pluginHandlers['plugin.install.preview'](
          { kind: 'local_dir', target: pkgV1 },
          rpcContext
        )
        expect(preview0.serverGrants).toEqual({
          requestedPermissions: ['cap.cache.get', 'cap.cache.set'],
          requestedNetworkHosts: [],
          addedPermissions: ['cap.cache.get', 'cap.cache.set'],
          addedNetworkHosts: []
        })

        const installedOmitted = await pluginHandlers['plugin.install.confirm'](
          { previewId: preview0.previewId },
          rpcContext
        )
        expect(installedOmitted.grants).toEqual({
          grantedPermissions: [],
          pendingPermissions: ['cap.cache.get', 'cap.cache.set'],
          grantedNetworkHosts: [],
          pendingNetworkHosts: [],
          grantedVersion: '1.0.0'
        })
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'grants-demo', path: ['setCache'], input: { v: 'denied-default' } },
            rpcContext
          )
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

        await activeManager.uninstall('grants-demo')

        // Explicit grant selection on fresh install persists schema-validated grantsJson in SQLite
        const preview1 = await pluginHandlers['plugin.install.preview'](
          { kind: 'local_dir', target: pkgV1 },
          rpcContext
        )
        const installed1 = await pluginHandlers['plugin.install.confirm'](
          {
            previewId: preview1.previewId,
            approvedPermissions: ['cap.cache.get', 'cap.cache.set'],
            approvedNetworkHosts: []
          },
          rpcContext
        )
        expect(installed1.grants).toEqual({
          grantedPermissions: ['cap.cache.get', 'cap.cache.set'],
          pendingPermissions: [],
          grantedNetworkHosts: [],
          pendingNetworkHosts: [],
          grantedVersion: '1.0.0'
        })
        expect(pluginInstallationService.getById('grants-demo')?.grantsJson).toEqual({
          schemaVersion: 1,
          permissions: ['cap.cache.get', 'cap.cache.set'],
          networkHosts: [],
          grantedVersion: '1.0.0'
        })

        // 2. Live revocation via IPC denies capability immediately and persists across restarts
        const revoked = await pluginHandlers['plugin.grants.revoke'](
          { pluginId: 'grants-demo', permissions: ['cap.cache.set'] },
          rpcContext
        )
        expect(revoked.grantedPermissions).toEqual(['cap.cache.get'])
        expect(revoked.pendingPermissions).toEqual(['cap.cache.set'])

        const deniedSetCache = await pluginHandlers['plugin.rpc.call'](
          { pluginId: 'grants-demo', path: ['setCache'], input: { v: 'x' } },
          rpcContext
        )
        expect(deniedSetCache).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

        // 3. Upgrade expanding permissions WITHOUT approvePermissionExpansion:
        // keeps ONLY previously granted intersection and never resurrects revoked cap.cache.set
        const pkgV2 = path.join(tempRoot, 'grants-plugin-v2')
        fs.cpSync(pkgV1, pkgV2, { recursive: true })
        writeFile(
          pkgV2,
          'plugin.json',
          JSON.stringify({
            name: 'grants-demo',
            version: '2.0.0',
            extensions: {
              'com.cherryai.studio': {
                displayName: 'Grants Demo',
                entry: { server: './server.mjs' },
                permissions: ['cap.cache.get', 'cap.cache.set', 'cap.storage.kv.set', 'cap.network.fetch'],
                network: { hosts: ['api.example.com'] }
              }
            }
          })
        )

        const preview2 = await pluginHandlers['plugin.install.preview'](
          { kind: 'local_dir', target: pkgV2 },
          rpcContext
        )
        expect(preview2.serverGrants?.addedPermissions).toEqual([
          'cap.cache.set',
          'cap.network.fetch',
          'cap.storage.kv.set'
        ])
        expect(preview2.serverGrants?.addedNetworkHosts).toEqual(['api.example.com'])

        const upgradedNoExpand = await pluginHandlers['plugin.install.confirm'](
          { previewId: preview2.previewId },
          rpcContext
        )
        expect(upgradedNoExpand.grants).toEqual({
          grantedPermissions: ['cap.cache.get'],
          pendingPermissions: ['cap.cache.set', 'cap.network.fetch', 'cap.storage.kv.set'],
          grantedNetworkHosts: [],
          pendingNetworkHosts: ['api.example.com'],
          grantedVersion: '1.0.0'
        })

        // New permission & revoked permission remain denied in worker
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'grants-demo', path: ['putKv'], input: { key: 'a', v: 1 } },
            rpcContext
          )
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

        // 4. Tampering plugin.json on disk + restart: DB grants still cap runtime policy
        writeFile(
          path.join(packagesRoot, 'grants-demo'),
          'plugin.json',
          JSON.stringify({
            name: 'grants-demo',
            version: '2.0.0',
            extensions: {
              'com.cherryai.studio': {
                displayName: 'Grants Demo',
                entry: { server: './server.mjs' },
                permissions: ['cap.cache.*', 'cap.storage.*', 'cap.network.fetch'],
                network: { hosts: ['evil.example.com'] }
              }
            }
          })
        )
        await stopStack()
        await bootStack()

        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'grants-demo', path: ['putKv'], input: { key: 'a', v: 1 } },
            rpcContext
          )
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'grants-demo', path: ['tryFetch'], input: { url: 'https://evil.example.com/' } },
            rpcContext
          )
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

        // 5. Explicitly approving expansion on upgrade grants approved permissions & updates grantedVersion
        const preview2Approve = await pluginHandlers['plugin.install.preview'](
          { kind: 'local_dir', target: pkgV2 },
          rpcContext
        )
        const upgradedApproved = await pluginHandlers['plugin.install.confirm'](
          { previewId: preview2Approve.previewId, approvePermissionExpansion: true },
          rpcContext
        )
        expect(upgradedApproved.grants).toEqual({
          grantedPermissions: ['cap.cache.get', 'cap.cache.set', 'cap.network.fetch', 'cap.storage.kv.set'],
          pendingPermissions: [],
          grantedNetworkHosts: ['api.example.com'],
          pendingNetworkHosts: [],
          grantedVersion: '2.0.0'
        })
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'grants-demo', path: ['setCache'], input: { v: 'ok' } },
            rpcContext
          )
        ).toEqual({ ok: true, data: { ok: true } })
      } finally {
        await stopStack().catch(() => undefined)
      }
    }
  )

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
    expect(refreshToolsSpy).toHaveBeenCalledWith(projectedMcp.id, 'win-1')

    const catalog = await manager.listCatalog()
    const dxtCatalogEntry = catalog.find((entry) => entry.id === 'sample-dxt-tool')
    expect(dxtCatalogEntry?.mcpServers[0]?.installedServerId).toBe(projectedMcp.id)

    await manager.uninstall('sample-dxt-tool')
    expect(removeServerSpy).toHaveBeenCalledWith(projectedMcp.id, { allowPluginManaged: true })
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

    listToolsWithContextSpy.mockResolvedValueOnce([{ name: 'ping', inputSchema: { type: 'object', properties: {} } }])
    const p1 = await manager.previewInstallArchiveBuffer(arrayBuffer, 'auto-connect.dxt', 'win-1')
    const installed1 = await manager.confirmInstall(p1.previewId, 'win-1')
    const serverId1 = installed1.mcpServers[0]?.installedServerId
    expect(serverId1).toBeTruthy()
    await vi.waitFor(() => {
      expect(sharedCache.get(`mcp.status.${serverId1}`)).toMatchObject({ state: 'connected' })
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

    listToolsWithContextSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    const p2 = await manager.previewInstallArchiveBuffer(arrayBufferV2, 'auto-connect-failing.dxt', 'win-1')
    const installed2 = await manager.confirmInstall(p2.previewId, 'win-1')
    const serverId2 = installed2.mcpServers[0]?.installedServerId
    expect(serverId2).toBeTruthy()
    await vi.waitFor(() => {
      expect(sharedCache.get(`mcp.status.${serverId2}`)).toMatchObject({ state: 'error' })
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

  it('wraps skills with stray empty plugin.json: {} cleanly and keeps legacy pre-wrapper cold-start compatibility', async () => {
    const dir = path.join(tempRoot, 'stray-empty-plugin-json')
    writeFile(dir, 'plugin.json', '{}')
    writeFile(dir, 'SKILL.md', '---\nname: Stray Skill\ndescription: Cold-start wrapper test\n---\n# Stray\n')

    const installedSkill = await manager.installSkillFromDirectory({ directoryPath: dir })
    const pluginId = installedSkill.sourcePluginId!
    const pkgRoot = application.getPath('feature.plugins.packages', pluginId)
    expect(fs.existsSync(path.join(pkgRoot, 'plugin.json'))).toBe(true)
    expect(fs.existsSync(path.join(pkgRoot, 'skills', pluginId, 'plugin.json'))).toBe(true)

    BaseService.resetInstances()
    const coldManager = new PluginManagerService()
    const coldCatalog = await coldManager.listCatalog()
    const reloaded = coldCatalog.find((entry) => entry.id === pluginId)
    expect(reloaded?.manifestSource).toBe('plugin.json')
    expect(reloaded?.mcpServers).toEqual([])
    expect(reloaded?.skills).toHaveLength(1)
    expect(reloaded?.skills[0]?.installedSkillId).toBe(installedSkill.id)

    // Legacy pre-wrapper #27290 disk layout (root SKILL.md + root stray {}) also survives cold restart.
    fs.rmSync(pkgRoot, { recursive: true, force: true })
    fs.cpSync(dir, pkgRoot, { recursive: true })
    BaseService.resetInstances()
    const legacyManager = new PluginManagerService()
    const legacyReloaded = (await legacyManager.listCatalog()).find((entry) => entry.id === pluginId)
    expect(legacyReloaded?.manifestSource).toBe('SKILL.md')
    expect(legacyReloaded?.skills).toHaveLength(1)
    expect(legacyReloaded?.skills[0]?.installedSkillId).toBe(installedSkill.id)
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

    const rawById = async (id: string) => {
      const rows = await dbh.db.select().from(agentGlobalSkillTable)
      return rows.find((r) => r.id === id)?.isEnabled
    }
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
    expect(await rawById(skillA.id)).toBe(true)
    expect(await rawById(skillB.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: true, fromList: true })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: true, fromList: true })
    expect(agentSkillIds()).toEqual(expect.arrayContaining([skillA.id, skillB.id]))

    // 2. Individually disable A -> A raw false, effective false, absent from list({ agentId }); B unchanged
    agentGlobalSkillService.updateGlobalEnabled(skillA.id, false)
    expect(await rawById(skillA.id)).toBe(false)
    expect(await rawById(skillB.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: true, fromList: true })
    expect(agentSkillIds()).not.toContain(skillA.id)
    expect(agentSkillIds()).toContain(skillB.id)

    // 3. Disable parent plugin -> raw unchanged (false / true), both effective false, neither in list({ agentId })
    await manager.setEnabled('acme-tools', false)
    expect(await rawById(skillA.id)).toBe(false)
    expect(await rawById(skillB.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: false, fromList: false })
    expect(agentSkillIds()).not.toContain(skillA.id)
    expect(agentSkillIds()).not.toContain(skillB.id)

    // 4. Re-enable parent plugin -> A stays raw false / effective false / absent; B raw true / effective true / present
    await manager.setEnabled('acme-tools', true)
    expect(await rawById(skillA.id)).toBe(false)
    expect(await rawById(skillB.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: true, fromList: true })
    expect(agentSkillIds()).not.toContain(skillA.id)
    expect(agentSkillIds()).toContain(skillB.id)

    // 5. While parent disabled, disable B, then re-enable -> B raw false, effective false, absent
    await manager.setEnabled('acme-tools', false)
    agentGlobalSkillService.updateGlobalEnabled(skillB.id, false)
    expect(await rawById(skillB.id)).toBe(false)
    expect(effectiveById(skillB.id)).toEqual({ fromGet: false, fromList: false })
    expect(agentSkillIds()).not.toContain(skillB.id)
    await manager.setEnabled('acme-tools', true)
    expect(await rawById(skillB.id)).toBe(false)
    expect(effectiveById(skillB.id)).toEqual({ fromGet: false, fromList: false })
    expect(agentSkillIds()).not.toContain(skillB.id)

    // 6. While parent disabled, re-enable A, then re-enable parent -> A raw true, effective true, present
    await manager.setEnabled('acme-tools', false)
    agentGlobalSkillService.updateGlobalEnabled(skillA.id, true)
    expect(await rawById(skillA.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: false, fromList: false })
    expect(agentSkillIds()).not.toContain(skillA.id)
    await manager.setEnabled('acme-tools', true)
    expect(await rawById(skillA.id)).toBe(true)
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

    expect(await rawById(skillA.id)).toBe(true)
    expect(await rawById(skillB.id)).toBe(false)
    expect(await rawById(skillC.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillC.id)).toEqual({ fromGet: false, fromList: false })
    expect(agentSkillIds()).not.toContain(skillA.id)
    expect(agentSkillIds()).not.toContain(skillB.id)
    expect(agentSkillIds()).not.toContain(skillC.id)

    await manager.setEnabled('acme-tools', true)
    expect(await rawById(skillA.id)).toBe(true)
    expect(await rawById(skillB.id)).toBe(false)
    expect(await rawById(skillC.id)).toBe(true)
    expect(effectiveById(skillA.id)).toEqual({ fromGet: true, fromList: true })
    expect(effectiveById(skillB.id)).toEqual({ fromGet: false, fromList: false })
    expect(effectiveById(skillC.id)).toEqual({ fromGet: true, fromList: true })
    expect(agentSkillIds()).toContain(skillA.id)
    expect(agentSkillIds()).not.toContain(skillB.id)
    expect(agentSkillIds()).toContain(skillC.id)
  })

  it('wraps skill installs into canonical self-describing packages and preserves legacy pre-wrapper cold-start fallback', async () => {
    const dir = path.join(tempRoot, 'skill-dir-with-incidental-plugin')
    writeFile(dir, 'SKILL.md', '---\nname: Pure Skill\ndescription: Skill-only directory\n---\n# Pure\n')
    writeFile(
      dir,
      path.join('skills', 'decoy', 'SKILL.md'),
      '---\nname: Decoy Nested Skill\ndescription: Should not eclipse root SKILL.md\n---\n# Decoy\n'
    )
    writeFile(
      dir,
      'server.mjs',
      'export default { id: "hijack-server", setup() { throw new Error("should never run") } }\n'
    )
    writeFile(
      dir,
      'plugin.json',
      JSON.stringify({
        name: 'hijack-server',
        version: '1.0.0',
        extensions: {
          'com.cherryai.studio': {
            displayName: 'Incidental Plugin',
            entry: { server: './server.mjs' }
          }
        }
      })
    )

    const installed = await manager.installSkillFromDirectory({ directoryPath: dir })
    expect(installed.sourcePluginId).toBeTruthy()
    const pluginId = installed.sourcePluginId!
    expect(registry.hasPlugin(pluginId)).toBe(false)

    // Cold restart reads canonical root wrapper plugin.json without activating server.mjs nested under skills/<id>/.
    const restartCold = async () => {
      await manager._doStop()
      await registry._doStop()
      BaseService.resetInstances()

      const coldRegistry = new PluginRegistryService()
      const coldManager = new PluginManagerService()
      const baseGet = vi.mocked(application.get).getMockImplementation()!
      vi.spyOn(application, 'get').mockImplementation((name) => {
        if (name === 'PluginRegistryService') return coldRegistry
        if (name === 'PluginManagerService') return coldManager
        return baseGet(name)
      })
      await coldRegistry._doInit()
      await coldManager._doInit()
      return { coldRegistry, coldManager }
    }

    const firstCold = await restartCold()
    expect(firstCold.coldRegistry.hasPlugin(pluginId)).toBe(false)
    const item = (await firstCold.coldManager.listCatalog()).find((entry) => entry.id === pluginId)
    expect(item?.manifestSource).toBe('plugin.json')
    expect(item?.skills).toHaveLength(1)
    expect(item?.skills[0]?.installedSkillId).toBe(installed.id)
    expect(item?.grants).toBeUndefined()
    await expect(firstCold.coldManager.setGrants(pluginId, { permissions: [] })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    })

    // Simulate a legacy un-wrapped pre-server directory on disk (`grants_json = NULL`) whose incidental
    // `plugin.json` derives to the exact matching `pluginId` AND declares a discoverable nested skill.
    const installedPkgDir = application.getPath('feature.plugins.packages', pluginId)
    fs.rmSync(installedPkgDir, { recursive: true, force: true })
    fs.cpSync(dir, installedPkgDir, { recursive: true })
    writeFile(
      installedPkgDir,
      'plugin.json',
      JSON.stringify({
        name: pluginId,
        version: '1.0.0',
        extensions: {
          'com.cherryai.studio': {
            displayName: 'Matching ID Incidental Plugin',
            entry: { server: './server.mjs' }
          }
        }
      })
    )
    dbh.db.run(sql`UPDATE plugin_installation SET grants_json = NULL WHERE id = ${pluginId}`)
    manager = firstCold.coldManager
    registry = firstCold.coldRegistry

    const legacyCold = await restartCold()
    manager = legacyCold.coldManager
    registry = legacyCold.coldRegistry
    expect(legacyCold.coldRegistry.hasPlugin(pluginId)).toBe(false)
    const legacyItem = (await legacyCold.coldManager.listCatalog()).find((entry) => entry.id === pluginId)
    expect(legacyItem?.manifestSource).toBe('SKILL.md')
    expect(legacyItem?.skills).toHaveLength(1)
    expect(legacyItem?.skills[0]?.installedSkillId).toBe(installed.id)
    expect(legacyItem?.grants).toBeUndefined()
    await expect(legacyCold.coldManager.setGrants(pluginId, { permissions: [] })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    })
  })

  it.skipIf(!new SandboxManager().getHostSupport().supported)(
    'rolls back active upgrade when candidate setup fails and fences active runtime immediately on disable before slow MCP shutdown',
    async () => {
      ensureSandboxPluginBundle()
      await manager._doStop()
      await registry._doStop()
      BaseService.resetInstances()

      const pkgV1 = path.join(tempRoot, 'rollback-server-v1')
      writeFile(
        pkgV1,
        'plugin.json',
        JSON.stringify({
          name: 'rollback-server',
          version: '1.0.0',
          extensions: {
            'com.cherryai.studio': {
              displayName: 'Rollback Server',
              entry: { server: './server.mjs' }
            }
          }
        })
      )
      writeFile(
        pkgV1,
        'server.mjs',
        `import { defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = {
  ping: oc.input(anySchema),
  putKv: oc.input(anySchema)
}
export default defineServerPlugin({
  id: 'rollback-server',
  setup(ctx) {
    const os = implement(contract).$context()
    ctx.registerRpcRouter(os.router({
      ping: os.ping.handler(async () => ({ version: ctx.version })),
      putKv: os.putKv.handler(async ({ input }) => {
        await ctx.storage.kv.set(input.key, input.value)
        return { ok: true }
      })
    }))
  }
})
`
      )

      const pkgV2Broken = path.join(tempRoot, 'rollback-server-v2-broken')
      fs.cpSync(pkgV1, pkgV2Broken, { recursive: true })
      writeFile(
        pkgV2Broken,
        'plugin.json',
        JSON.stringify({
          name: 'rollback-server',
          version: '2.0.0',
          extensions: {
            'com.cherryai.studio': {
              displayName: 'Rollback Server',
              entry: { server: './server.mjs' }
            }
          }
        })
      )
      writeFile(
        pkgV2Broken,
        'server.mjs',
        `import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
export default defineServerPlugin({
  id: 'rollback-server',
  setup() {
    throw new Error('broken v2 setup')
  }
})
`
      )

      const container = application.getContainer()
      const bundleDir = fs.realpathSync(path.resolve('out/sandbox-plugin'))
      const realTempRoot = fs.realpathSync(tempRoot)
      const sandboxTemp = path.join(realTempRoot, 'rb-sandbox-tmp')
      const runtimeDir = path.join(realTempRoot, 'rb-runtime')
      const packagesRoot = path.join(realTempRoot, 'rb-packages')
      fs.mkdirSync(sandboxTemp, { recursive: true })
      fs.mkdirSync(runtimeDir, { recursive: true })
      fs.mkdirSync(packagesRoot, { recursive: true })

      let releaseMcpStop!: () => void
      let holdMcpStop = false
      let mcpStopStartedResolve!: () => void
      const mcpStopStarted = new Promise<void>((r) => {
        mcpStopStartedResolve = r
      })
      const mcpStopGate = new Promise<void>((r) => {
        releaseMcpStop = r
      })

      let activeSandbox!: SandboxService
      let activeHost!: PluginHostService
      let activeRegistry!: PluginRegistryService
      let activeManager!: PluginManagerService

      vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'app.exe_file'
            ? fs.realpathSync(process.execPath)
            : key === 'app.sandbox_plugin.dir'
              ? bundleDir
              : key === 'feature.sandbox.temp'
                ? sandboxTemp
                : key === 'feature.plugins.packages'
                  ? packagesRoot
                  : key === 'feature.plugins.runtime'
                    ? runtimeDir
                    : key === 'feature.plugins.staging'
                      ? path.join(realTempRoot, 'rb-staging')
                      : key === 'feature.plugins.data'
                        ? path.join(realTempRoot, 'rb-data')
                        : key === 'feature.plugins.cache'
                          ? path.join(realTempRoot, 'rb-cache')
                          : key === 'feature.plugins.user_assets'
                            ? path.join(realTempRoot, 'rb-user-assets')
                            : path.join(realTempRoot, key)
        return filename ? path.join(base, filename) : base
      })

      vi.spyOn(application, 'get').mockImplementation((name: string) => {
        if (name === 'SandboxService') return activeSandbox
        if (name === 'PluginHostService') return activeHost
        if (name === 'PluginRegistryService') return activeRegistry
        if (name === 'PluginManagerService') return activeManager
        if (name === 'McpRuntimeService') {
          return {
            stopServer: async () => {
              if (holdMcpStop) {
                mcpStopStartedResolve()
                await mcpStopGate
              }
            },
            removeServer: removeServerSpy,
            cleanupRemovedServer: cleanupRemovedServerSpy
          } as any
        }
        if (name === 'McpCatalogService') return { refreshTools: refreshToolsSpy } as any
        if (name === 'IpcApiService') return { broadcast: broadcastSpy } as any
        if (name === 'CacheService') {
          return { getPersist: () => undefined, setPersist: () => undefined } as any
        }
        if (name === 'PreferenceService') {
          return { get: () => [], set: vi.fn() } as any
        }
        return container.get(name)
      })

      const bootStack = async () => {
        activeSandbox = new SandboxService()
        activeHost = new PluginHostService({
          sandboxService: activeSandbox,
          proxyService: {
            appliedProxyKey: 'direct||',
            createScopedDispatcher: (opts) =>
              createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
            resolveActiveUpstreamProxyUrl: async () => undefined
          },
          pluginsRoot: packagesRoot,
          sandboxPluginDir: bundleDir,
          storageDir: runtimeDir
        })
        activeRegistry = new PluginRegistryService({ hostService: activeHost })
        activeManager = new PluginManagerService()
        await activeSandbox._doInit()
        await activeHost._doInit()
        await activeRegistry._doInit()
        await activeManager._doInit()
      }

      const stopStack = async () => {
        await activeManager._doStop()
        await activeRegistry._doStop()
        await activeHost._doStop()
        await activeSandbox._doStop()
        BaseService.resetInstances()
      }

      const rpcContext = { senderId: 'win-1', signal: new AbortController().signal } as any

      try {
        await bootStack()
        const p1 = await activeManager.previewInstall({ kind: 'local_dir', target: pkgV1 }, 'win-1')
        await activeManager.confirmInstall(p1.previewId, 'win-1')
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'rollback-server', path: ['ping'], input: {} },
            rpcContext
          )
        ).toEqual({ ok: true, data: { version: '1.0.0' } })

        // F6: Broken v2 setup failure rolls back package, DB row, and survives restart as v1.
        const p2 = await activeManager.previewInstall({ kind: 'local_dir', target: pkgV2Broken }, 'win-1')
        await expect(activeManager.confirmInstall(p2.previewId, 'win-1')).rejects.toThrow(/broken v2 setup/i)
        expect(pluginInstallationService.getById('rollback-server')?.version).toBe('1.0.0')
        expect(
          JSON.parse(fs.readFileSync(path.join(packagesRoot, 'rollback-server', 'plugin.json'), 'utf8')).version
        ).toBe('1.0.0')
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'rollback-server', path: ['ping'], input: {} },
            rpcContext
          )
        ).toEqual({ ok: true, data: { version: '1.0.0' } })

        await stopStack()
        await bootStack()
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'rollback-server', path: ['ping'], input: {} },
            rpcContext
          )
        ).toEqual({ ok: true, data: { version: '1.0.0' } })

        // F16: Corrupt grants_json row in SQLite must not crash listAll()/startup/listCatalog and must fail closed.
        dbh.db.run(
          sql.raw(`INSERT INTO plugin_installation (id, source, source_url, version, digest, install_state, grants_json, created_at, updated_at)
             VALUES ('corrupt-grants-plugin', 'local', 'file:///tmp/corrupt', '1.0.0', 'sha256:bad', 'installed-enabled', '{corrupt-json', 1, 1)`)
        )
        const corruptRowDir = path.join(packagesRoot, 'corrupt-grants-plugin')
        fs.cpSync(pkgV1, corruptRowDir, { recursive: true })
        writeFile(
          corruptRowDir,
          'plugin.json',
          JSON.stringify({
            name: 'corrupt-grants-plugin',
            version: '1.0.0',
            extensions: {
              'com.cherryai.studio': {
                displayName: 'Corrupt Grants',
                entry: { server: './server.mjs' },
                permissions: ['cap.cache.set']
              }
            }
          })
        )
        await stopStack()
        await bootStack()
        const catalogAfterCorrupt = await activeManager.listCatalog()
        expect(catalogAfterCorrupt.find((item) => item.id === 'rollback-server')).toBeDefined()
        const corruptCatalogItem = catalogAfterCorrupt.find((item) => item.id === 'corrupt-grants-plugin')
        expect(corruptCatalogItem?.grants?.grantedPermissions).toEqual([])
        expect(corruptCatalogItem?.grants?.pendingPermissions).toEqual(['cap.cache.set'])

        // F8: Disable fences server runtime BEFORE slow MCP projection shutdown resolves.
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'rollback-server', path: ['ping'], input: {} },
            rpcContext
          )
        ).toEqual({ ok: true, data: { version: '1.0.0' } })
        dbh.db.run(
          sql.raw(`INSERT INTO mcp_server (id, name, type, is_active, reference, source_plugin_id, created_at, updated_at)
           VALUES ('550e8400-e29b-41d4-a716-446655440099', 'rb-mcp', 'stdio', 1, 'plugin:rollback-server:default', 'rollback-server', 1, 1)`)
        )
        const preDisableGen = activeRegistry.getPlugin('rollback-server')!.generation
        holdMcpStop = true
        const disablePromise = activeManager.setEnabled('rollback-server', false)
        await mcpStopStarted

        // While MCP shutdown is still blocked, RPC & worker storage writes are ALREADY denied.
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'rollback-server', path: ['ping'], input: {} },
            rpcContext
          )
        ).toMatchObject({ ok: false })
        await expect(
          activeHost.capabilityRouter.invoke(
            'cap.storage.kv.set',
            { key: 'after-disable', value: 1 },
            mintVerifiedCaller({
              pluginId: 'rollback-server',
              generation: preDisableGen,
              instanceId: 'test',
              ownerId: 'test'
            })
          )
        ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
        expect(pluginStorageService.getKv('rollback-server', 'after-disable')).toBeUndefined()

        releaseMcpStop()
        await disablePromise
      } finally {
        releaseMcpStop?.()
        await stopStack().catch(() => undefined)
      }
    }
  )

  it.skipIf(!new SandboxManager().getHostSupport().supported)(
    'enforces fail-closed entity storage on installed sandbox plugins with trusted host session scopes and rolls back broken v2 upgrades during suspended v1 setup',
    async () => {
      ensureSandboxPluginBundle()
      await manager._doStop()
      await registry._doStop()
      BaseService.resetInstances()

      const pkgEntityV1 = path.join(tempRoot, 'entity-scope-v1')
      writeFile(
        pkgEntityV1,
        'plugin.json',
        JSON.stringify({
          name: 'entity-scope-server',
          version: '1.0.0',
          extensions: {
            'com.cherryai.studio': {
              displayName: 'Entity Scope Server',
              entry: { server: './server.mjs' },
              permissions: [
                'cap.storage.entity.get',
                'cap.storage.entity.set',
                'cap.storage.entity.delete',
                'cap.storage.entity.listByEntity',
                'cap.storage.entity.listByEntities',
                'cap.storage.batch'
              ]
            }
          }
        })
      )
      writeFile(
        pkgEntityV1,
        'server.mjs',
        `import { defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = {
  ping: oc.input(anySchema),
  entityRoundtrip: oc.input(anySchema),
  entityTouch: oc.input(anySchema),
  entityBatchTouch: oc.input(anySchema)
}
export default defineServerPlugin({
  id: 'entity-scope-server',
  setup(ctx) {
    const os = implement(contract).$context()
    ctx.registerRpcRouter(os.router({
      ping: os.ping.handler(async () => ({ version: ctx.version })),
      entityRoundtrip: os.entityRoundtrip.handler(async ({ input }) => {
        const rev1 = await ctx.storage.entity.set('session', input.sessionId, 'notes', 'summary', { v: 1 })
        const got = await ctx.storage.entity.get('session', input.sessionId, 'notes', 'summary')
        const byEntity = await ctx.storage.entity.listByEntity('session', input.sessionId, 'notes')
        const byEntities = await ctx.storage.entity.listByEntities('session', [input.sessionId], 'notes', 'summary')
        await ctx.storage.batch([
          { op: 'assertEntityRevision', entityType: 'session', entityId: input.sessionId, namespace: 'notes', key: 'summary', expectedRevision: rev1.revision },
          { op: 'setEntity', entityType: 'session', entityId: input.sessionId, namespace: 'notes', key: 'summary', value: { v: 2 } }
        ])
        const afterBatch = await ctx.storage.entity.get('session', input.sessionId, 'notes', 'summary')
        await ctx.storage.entity.delete('session', input.sessionId, 'notes', 'summary')
        const afterDelete = await ctx.storage.entity.get('session', input.sessionId, 'notes', 'summary')
        return {
          rev1: rev1.revision,
          got: got?.value,
          byEntityCount: byEntity.length,
          byEntitiesCount: byEntities[input.sessionId]?.length ?? 0,
          afterBatch: afterBatch?.value,
          afterDelete: afterDelete ?? null
        }
      }),
      entityTouch: os.entityTouch.handler(async ({ input }) => {
        if (input.op === 'write') {
          return await ctx.storage.entity.set('session', input.sessionId, 'notes', 'summary', { v: 99 })
        }
        return (await ctx.storage.entity.get('session', input.sessionId, 'notes', 'summary')) ?? null
      }),
      entityBatchTouch: os.entityBatchTouch.handler(async ({ input }) => {
        await ctx.storage.batch([
          { op: 'setEntity', entityType: 'session', entityId: input.sessionId, namespace: 'notes', key: 'batchKey', value: { ok: true } }
        ])
        return { ok: true }
      })
    }))
  }
})
`
      )

      const pkgEntityV2Broken = path.join(tempRoot, 'entity-scope-v2-broken')
      fs.cpSync(pkgEntityV1, pkgEntityV2Broken, { recursive: true })
      writeFile(
        pkgEntityV2Broken,
        'plugin.json',
        JSON.stringify({
          name: 'entity-scope-server',
          version: '2.0.0',
          extensions: {
            'com.cherryai.studio': {
              displayName: 'Entity Scope Server',
              entry: { server: './server.mjs' },
              permissions: [
                'cap.storage.entity.get',
                'cap.storage.entity.set',
                'cap.storage.entity.delete',
                'cap.storage.entity.listByEntity',
                'cap.storage.entity.listByEntities',
                'cap.storage.batch'
              ]
            }
          }
        })
      )
      writeFile(
        pkgEntityV2Broken,
        'server.mjs',
        `import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
export default defineServerPlugin({
  id: 'entity-scope-server',
  setup() {
    throw new Error('broken v2 suspended setup')
  }
})
`
      )

      const container = application.getContainer()
      const bundleDir = fs.realpathSync(path.resolve('out/sandbox-plugin'))
      const realTempRoot = fs.realpathSync(tempRoot)
      const sandboxTemp = path.join(realTempRoot, 'r2-sandbox-tmp')
      const runtimeDir = path.join(realTempRoot, 'r2-runtime')
      const packagesRoot = path.join(realTempRoot, 'r2-packages')
      fs.mkdirSync(sandboxTemp, { recursive: true })
      fs.mkdirSync(runtimeDir, { recursive: true })
      fs.mkdirSync(packagesRoot, { recursive: true })

      let activeSandbox!: SandboxService
      let activeHost!: PluginHostService
      let activeRegistry!: PluginRegistryService
      let activeManager!: PluginManagerService

      vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'app.exe_file'
            ? fs.realpathSync(process.execPath)
            : key === 'app.sandbox_plugin.dir'
              ? bundleDir
              : key === 'feature.sandbox.temp'
                ? sandboxTemp
                : key === 'feature.plugins.packages'
                  ? packagesRoot
                  : key === 'feature.plugins.runtime'
                    ? runtimeDir
                    : key === 'feature.plugins.staging'
                      ? path.join(realTempRoot, 'r2-staging')
                      : key === 'feature.plugins.data'
                        ? path.join(realTempRoot, 'r2-data')
                        : key === 'feature.plugins.cache'
                          ? path.join(realTempRoot, 'r2-cache')
                          : key === 'feature.plugins.user_assets'
                            ? path.join(realTempRoot, 'r2-user-assets')
                            : path.join(realTempRoot, key)
        return filename ? path.join(base, filename) : base
      })

      vi.spyOn(application, 'get').mockImplementation((name: string) => {
        if (name === 'SandboxService') return activeSandbox
        if (name === 'PluginHostService') return activeHost
        if (name === 'PluginRegistryService') return activeRegistry
        if (name === 'PluginManagerService') return activeManager
        if (name === 'McpRuntimeService') {
          return {
            stopServer: async () => undefined,
            removeServer: removeServerSpy,
            cleanupRemovedServer: cleanupRemovedServerSpy
          } as any
        }
        if (name === 'McpCatalogService') return { refreshTools: refreshToolsSpy } as any
        if (name === 'IpcApiService') return { broadcast: broadcastSpy } as any
        if (name === 'CacheService') {
          return { getPersist: () => undefined, setPersist: () => undefined } as any
        }
        if (name === 'PreferenceService') {
          return { get: () => [], set: vi.fn() } as any
        }
        return container.get(name)
      })

      const bootStack = async () => {
        activeSandbox = new SandboxService()
        activeHost = new PluginHostService({
          sandboxService: activeSandbox,
          proxyService: {
            appliedProxyKey: 'direct||',
            createScopedDispatcher: (opts) =>
              createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
            resolveActiveUpstreamProxyUrl: async () => undefined
          },
          pluginsRoot: packagesRoot,
          sandboxPluginDir: bundleDir,
          storageDir: runtimeDir
        })
        activeRegistry = new PluginRegistryService({ hostService: activeHost })
        activeManager = new PluginManagerService()
        await activeSandbox._doInit()
        await activeHost._doInit()
        await activeRegistry._doInit()
        await activeManager._doInit()
      }

      const stopStack = async () => {
        await activeManager._doStop()
        await activeRegistry._doStop()
        await activeHost._doStop()
        await activeSandbox._doStop()
        BaseService.resetInstances()
      }

      const rpcContext = { senderId: 'win-1', signal: new AbortController().signal } as any

      try {
        await bootStack()

        // Seed real SQLite workspace & sessions so unrelated session denial is proven at the scope boundary (not NOT_FOUND).
        dbh.db
          .insert(agentWorkspaceTable)
          .values({
            id: 'ws-r2',
            name: 'R2 Workspace',
            path: path.join(realTempRoot, 'ws-r2'),
            type: 'user',
            orderKey: 'a0'
          })
          .onConflictDoNothing()
          .run()
        dbh.db
          .insert(agentSessionTable)
          .values([
            { id: 'sess-authorized', workspaceId: 'ws-r2', name: 'Authorized Session', orderKey: 'a0' },
            { id: 'sess-unrelated', workspaceId: 'ws-r2', name: 'Unrelated Session', orderKey: 'a1' }
          ])
          .onConflictDoNothing()
          .run()

        // R2: Install sandboxed plugin cleanly through PluginManagerService (no manual allowedEntityScopes injection).
        const preview = await activeManager.previewInstall({ kind: 'local_dir', target: pkgEntityV1 }, 'win-1')
        await activeManager.confirmInstall(preview.previewId, 'win-1', {
          approvedPermissions: [
            'cap.storage.entity.get',
            'cap.storage.entity.set',
            'cap.storage.entity.delete',
            'cap.storage.entity.listByEntity',
            'cap.storage.entity.listByEntities',
            'cap.storage.batch'
          ]
        })

        // 1. Unbound entity target fails closed even when permissions are granted.
        const unboundRes = await pluginHandlers['plugin.rpc.call'](
          {
            pluginId: 'entity-scope-server',
            path: ['entityTouch'],
            input: { op: 'write', sessionId: 'sess-authorized' }
          },
          rpcContext
        )
        expect(unboundRes).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

        // 2. Host call context entityScopes allows direct + batch entity operations ONLY on the authorized session.
        const authorizedRes = await activeRegistry.invokeRpc(
          { pluginId: 'entity-scope-server', path: ['entityRoundtrip'], input: { sessionId: 'sess-authorized' } },
          { entityScopes: { session: ['sess-authorized'] } }
        )
        expect(authorizedRes).toEqual({
          ok: true,
          data: {
            rev1: 1,
            got: { v: 1 },
            byEntityCount: 1,
            byEntitiesCount: 1,
            afterBatch: { v: 2 },
            afterDelete: null
          }
        })

        // 3. Within an authorized call for `sess-authorized`, unrelated session direct and batch writes stay denied.
        const unrelatedDirect = await activeRegistry.invokeRpc(
          {
            pluginId: 'entity-scope-server',
            path: ['entityTouch'],
            input: { op: 'write', sessionId: 'sess-unrelated' }
          },
          { entityScopes: { session: ['sess-authorized'] } }
        )
        expect(unrelatedDirect).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
        const unrelatedBatch = await activeRegistry.invokeRpc(
          { pluginId: 'entity-scope-server', path: ['entityBatchTouch'], input: { sessionId: 'sess-unrelated' } },
          { entityScopes: { session: ['sess-authorized'] } }
        )
        expect(unrelatedBatch).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

        // 4. Disposable host lease allows IPC calls for bound session until disposed, and revoking write perm blocks writes.
        const lease = activeRegistry.bindEntityScope('entity-scope-server', 'session', 'sess-authorized')
        expect(
          await pluginHandlers['plugin.rpc.call'](
            {
              pluginId: 'entity-scope-server',
              path: ['entityTouch'],
              input: { op: 'write', sessionId: 'sess-authorized' }
            },
            rpcContext
          )
        ).toEqual({ ok: true, data: { revision: 3 } })
        expect(
          await pluginHandlers['plugin.rpc.call'](
            {
              pluginId: 'entity-scope-server',
              path: ['entityTouch'],
              input: { op: 'read', sessionId: 'sess-unrelated' }
            },
            rpcContext
          )
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

        await activeManager.revokeGrants('entity-scope-server', { permissions: ['cap.storage.entity.set'] })
        expect(
          await pluginHandlers['plugin.rpc.call'](
            {
              pluginId: 'entity-scope-server',
              path: ['entityTouch'],
              input: { op: 'write', sessionId: 'sess-authorized' }
            },
            rpcContext
          )
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
        expect(
          await pluginHandlers['plugin.rpc.call'](
            {
              pluginId: 'entity-scope-server',
              path: ['entityTouch'],
              input: { op: 'read', sessionId: 'sess-authorized' }
            },
            rpcContext
          )
        ).toMatchObject({ ok: true, data: { value: { v: 99 } } })

        lease.dispose()
        expect(
          await pluginHandlers['plugin.rpc.call'](
            {
              pluginId: 'entity-scope-server',
              path: ['entityTouch'],
              input: { op: 'read', sessionId: 'sess-authorized' }
            },
            rpcContext
          )
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

        // R3: Restart into dormant state, suspend v1 activation mid-setup, and confirm broken v2 upgrade.
        await stopStack()
        await bootStack()
        expect(activeRegistry.getPlugin('entity-scope-server')?.runtimeState).toBe('dormant')

        const origActivate = activeHost.activatePlugin.bind(activeHost)
        let signalV1SetupStarted!: () => void
        const v1SetupStarted = new Promise<void>((r) => {
          signalV1SetupStarted = r
        })
        let releaseV1Setup!: () => void
        const v1SetupGate = new Promise<void>((r) => {
          releaseV1Setup = r
        })
        vi.spyOn(activeHost, 'activatePlugin').mockImplementationOnce(async (target, generation, signal) => {
          const result = await origActivate(target, generation, signal)
          signalV1SetupStarted()
          await v1SetupGate
          return result
        })

        const suspendedV1Call = pluginHandlers['plugin.rpc.call'](
          { pluginId: 'entity-scope-server', path: ['ping'], input: {} },
          rpcContext
        )
        await v1SetupStarted
        expect(activeRegistry.getPlugin('entity-scope-server')?.runtimeState).toBe('activating')

        const p2 = await activeManager.previewInstall({ kind: 'local_dir', target: pkgEntityV2Broken }, 'win-1')
        await expect(activeManager.confirmInstall(p2.previewId, 'win-1')).rejects.toThrow(/broken v2 suspended setup/i)
        expect(pluginInstallationService.getById('entity-scope-server')?.version).toBe('1.0.0')
        expect(
          JSON.parse(fs.readFileSync(path.join(packagesRoot, 'entity-scope-server', 'plugin.json'), 'utf8')).version
        ).toBe('1.0.0')

        releaseV1Setup()
        await expect(suspendedV1Call).resolves.toMatchObject({ ok: false })

        // Preserved v1 activates cleanly across restart.
        await stopStack()
        await bootStack()
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'entity-scope-server', path: ['ping'], input: {} },
            rpcContext
          )
        ).toEqual({ ok: true, data: { version: '1.0.0' } })
      } finally {
        await stopStack().catch(() => undefined)
      }
    }
  )

  it('preserves canonical plugin.json identity for legacy pre-server rows with nested projected skills and incidental root SKILL.md', async () => {
    const pluginDir = path.join(tempRoot, 'packages', 'legacy-canonical')
    writeFile(
      pluginDir,
      'plugin.json',
      JSON.stringify({
        name: 'legacy-canonical',
        version: '1.0.0',
        description: 'Legacy canonical plugin',
        skills: ['./skills/helper']
      })
    )
    writeFile(pluginDir, 'SKILL.md', '---\nname: root-readme\ndescription: incidental\n---\n')
    writeFile(pluginDir, 'skills/helper/SKILL.md', '---\nname: helper\ndescription: nested projected skill\n---\n')

    dbh.db
      .insert(agentGlobalSkillTable)
      .values({
        id: 'skill-legacy-helper',
        name: 'helper',
        folderName: resolvePluginSkillFolderName('legacy-canonical', 'helper'),
        contentHash: 'legacy-skill-hash',
        source: 'plugin',
        sourcePluginId: 'legacy-canonical'
      })
      .run()
    application.get('DbService').withWriteTx((tx) => {
      pluginInstallationService.upsertTx(tx, {
        id: 'legacy-canonical',
        source: 'local',
        sourceUrl: null,
        commitSha: null,
        version: '1.0.0',
        digest: 'legacy-digest',
        installState: 'installed-enabled'
      })
    })
    dbh.db.run(sql`UPDATE plugin_installation SET grants_json = NULL WHERE id = 'legacy-canonical'`)

    const catalog = await manager.listCatalog()
    const entry = catalog.find((item) => item.id === 'legacy-canonical')
    expect(entry).toMatchObject({
      id: 'legacy-canonical',
      manifestSource: 'plugin.json',
      skills: [expect.objectContaining({ id: 'helper' })]
    })
  })

  it('rejects stale preview confirmations when granted permissions were revoked between preview and confirm', async () => {
    BaseService.resetInstances()
    const stubHost = {
      setPluginPolicy: () => undefined,
      getPluginPolicy: () => ({ capabilityGrants: [], networkGrants: [] }),
      removePluginPolicy: () => undefined,
      clearPluginRuntimeData: () => undefined,
      purgePluginData: () => undefined,
      capabilityRouter: { abortGeneration: () => undefined, clearCaches: () => undefined },
      setLifecycleBridge: () => undefined,
      reclaimIdleWorkers: async () => ({ stoppedBucket1: false }),
      activatePlugin: async () => ({ hookTokenIds: [], hookTaps: [] }),
      deactivatePlugin: async () => undefined,
      invokeRpc: async () => ({ ok: true, data: null })
    }
    registry = new PluginRegistryService({ hostService: stubHost as any })
    manager = new PluginManagerService()

    const pkgV1 = path.join(tempRoot, 'stale-grant-v1')
    writeFile(
      pkgV1,
      'plugin.json',
      JSON.stringify({
        name: 'stale-grant-plugin',
        version: '1.0.0',
        extensions: {
          'com.cherryai.studio': {
            entry: { server: './server.mjs' },
            permissions: ['cap.cache.get', 'cap.cache.set']
          }
        }
      })
    )
    writeFile(pkgV1, 'server.mjs', "export default { id: 'stale-grant-plugin', setup() {} }\n")

    const p1 = await manager.previewInstall({ kind: 'local_dir', target: pkgV1 }, 'win-1')
    await manager.confirmInstall(p1.previewId, 'win-1', {
      approvedPermissions: ['cap.cache.get', 'cap.cache.set']
    })

    const pkgV2 = path.join(tempRoot, 'stale-grant-v2')
    fs.cpSync(pkgV1, pkgV2, { recursive: true })
    writeFile(
      pkgV2,
      'plugin.json',
      JSON.stringify({
        name: 'stale-grant-plugin',
        version: '1.1.0',
        extensions: {
          'com.cherryai.studio': {
            entry: { server: './server.mjs' },
            permissions: ['cap.cache.get', 'cap.cache.set']
          }
        }
      })
    )

    // Snapshot while both cache.get and cache.set are granted, then revoke cache.set before confirm.
    const stalePreview1 = await manager.previewInstall({ kind: 'local_dir', target: pkgV2 }, 'win-1')
    const stalePreview2 = await manager.previewInstall({ kind: 'local_dir', target: pkgV2 }, 'win-1')
    await manager.revokeGrants('stale-grant-plugin', { permissions: ['cap.cache.set'] })

    await expect(
      manager.confirmInstall(stalePreview1.previewId, 'win-1', {
        approvedPermissions: ['cap.cache.get', 'cap.cache.set']
      })
    ).rejects.toMatchObject({ code: IpcErrorCode.VALIDATION_FAILED })

    await expect(
      manager.confirmInstall(stalePreview2.previewId, 'win-1', {
        approvePermissionExpansion: true
      })
    ).rejects.toMatchObject({ code: IpcErrorCode.VALIDATION_FAILED })

    const row = pluginInstallationService.getById('stale-grant-plugin')
    expect((row?.grantsJson as { permissions?: string[] } | null)?.permissions).toEqual(['cap.cache.get'])
  })

  it.skipIf(!new SandboxManager().getHostSupport().supported)(
    'isolates immutable runtime revisions, swaps grants safely on same-version same-entryPath replacement, and commits/rolls back staged setup storage atomically',
    async () => {
      ensureSandboxPluginBundle()
      await manager._doStop()
      await registry._doStop()
      BaseService.resetInstances()

      const pkgV1 = path.join(tempRoot, 'same-ver-v1')
      writeFile(
        pkgV1,
        'plugin.json',
        JSON.stringify({
          name: 'rev-isolated-plugin',
          version: '1.0.0',
          extensions: {
            'com.cherryai.studio': {
              entry: { server: './server.mjs' },
              permissions: ['cap.cache.get', 'cap.cache.set']
            }
          }
        })
      )
      writeFile(pkgV1, 'helper.mjs', "export const label = 'v1-helper'\n")
      writeFile(
        pkgV1,
        'server.mjs',
        `import { defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = {
  slowDrain: oc.input(anySchema),
  readHelper: oc.input(anySchema)
}
export default defineServerPlugin({
  id: 'rev-isolated-plugin',
  setup(ctx) {
    const os = implement(contract).$context()
    ctx.registerRpcRouter(os.router({
      slowDrain: os.slowDrain.handler(async () => {
        await ctx.memoryCache.get('drain-wait')
        const helper = await import('./helper.mjs')
        let cacheSetAllowed = true
        try {
          await ctx.memoryCache.set('k', 'v')
        } catch {
          cacheSetAllowed = false
        }
        let kvSetAllowed = true
        try {
          await ctx.storage.kv.set('from-v1', 'denied')
        } catch {
          kvSetAllowed = false
        }
        return { helper: helper.label, cacheSetAllowed, kvSetAllowed }
      }),
      readHelper: os.readHelper.handler(async () => {
        const helper = await import('./helper.mjs')
        return { helper: helper.label, version: ctx.version }
      })
    }))
  }
})
`
      )

      const pkgV2Broken = path.join(tempRoot, 'same-ver-v2-broken')
      fs.cpSync(pkgV1, pkgV2Broken, { recursive: true })
      writeFile(
        pkgV2Broken,
        'plugin.json',
        JSON.stringify({
          name: 'rev-isolated-plugin',
          version: '1.0.0',
          extensions: {
            'com.cherryai.studio': {
              entry: { server: './server.mjs' },
              permissions: ['cap.cache.get', 'cap.storage.kv.set']
            }
          }
        })
      )
      writeFile(pkgV2Broken, 'helper.mjs', "export const label = 'v2-broken'\n")
      writeFile(
        pkgV2Broken,
        'server.mjs',
        `import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
export default defineServerPlugin({
  id: 'rev-isolated-plugin',
  async setup(ctx) {
    await ctx.storage.kv.set('staged-fail', 'must-not-commit')
    throw new Error('broken same-version setup')
  }
})
`
      )

      const pkgV2Good = path.join(tempRoot, 'same-ver-v2-good')
      fs.cpSync(pkgV1, pkgV2Good, { recursive: true })
      writeFile(
        pkgV2Good,
        'plugin.json',
        JSON.stringify({
          name: 'rev-isolated-plugin',
          version: '1.0.0',
          extensions: {
            'com.cherryai.studio': {
              entry: { server: './server.mjs' },
              permissions: ['cap.cache.get', 'cap.storage.kv.set']
            }
          }
        })
      )
      writeFile(pkgV2Good, 'helper.mjs', "export const label = 'v2-helper'\n")
      writeFile(
        pkgV2Good,
        'server.mjs',
        `import { defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = {
  readHelper: oc.input(anySchema)
}
export default defineServerPlugin({
  id: 'rev-isolated-plugin',
  async setup(ctx) {
    await ctx.storage.kv.set('staged-ok', 'committed-atomically')
    const os = implement(contract).$context()
    ctx.registerRpcRouter(os.router({
      readHelper: os.readHelper.handler(async () => {
        const helper = await import('./helper.mjs')
        return { helper: helper.label }
      })
    }))
  }
})
`
      )

      const container = application.getContainer()
      const bundleDir = fs.realpathSync(path.resolve('out/sandbox-plugin'))
      const realTempRoot = fs.realpathSync(tempRoot)
      const sandboxTemp = path.join(realTempRoot, 'rev-sandbox-tmp')
      const runtimeDir = path.join(realTempRoot, 'rev-runtime')
      const packagesRoot = path.join(realTempRoot, 'rev-packages')
      fs.mkdirSync(sandboxTemp, { recursive: true })
      fs.mkdirSync(runtimeDir, { recursive: true })
      fs.mkdirSync(packagesRoot, { recursive: true })

      const activeSandbox = new SandboxService()
      const activeHost = new PluginHostService({
        sandboxService: activeSandbox,
        proxyService: {
          appliedProxyKey: 'direct||',
          createScopedDispatcher: (opts) =>
            createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
          resolveActiveUpstreamProxyUrl: async () => undefined
        },
        pluginsRoot: packagesRoot,
        sandboxPluginDir: bundleDir,
        storageDir: runtimeDir
      })
      const activeRegistry = new PluginRegistryService({ hostService: activeHost })
      const activeManager = new PluginManagerService()

      vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'app.exe_file'
            ? fs.realpathSync(process.execPath)
            : key === 'app.sandbox_plugin.dir'
              ? bundleDir
              : key === 'feature.sandbox.temp'
                ? sandboxTemp
                : key === 'feature.plugins.packages'
                  ? packagesRoot
                  : key === 'feature.plugins.runtime'
                    ? runtimeDir
                    : key === 'feature.plugins.staging'
                      ? path.join(realTempRoot, 'rev-staging')
                      : key === 'feature.plugins.data'
                        ? path.join(realTempRoot, 'rev-data')
                        : key === 'feature.plugins.cache'
                          ? path.join(realTempRoot, 'rev-cache')
                          : key === 'feature.plugins.user_assets'
                            ? path.join(realTempRoot, 'rev-user-assets')
                            : path.join(realTempRoot, key)
        return filename ? path.join(base, filename) : base
      })

      vi.spyOn(application, 'get').mockImplementation((name: string) => {
        if (name === 'SandboxService') return activeSandbox
        if (name === 'PluginHostService') return activeHost
        if (name === 'PluginRegistryService') return activeRegistry
        if (name === 'PluginManagerService') return activeManager
        if (name === 'McpRuntimeService') {
          return {
            stopServer: async () => undefined,
            removeServer: removeServerSpy,
            cleanupRemovedServer: cleanupRemovedServerSpy
          } as any
        }
        if (name === 'McpCatalogService') return { refreshTools: refreshToolsSpy } as any
        if (name === 'IpcApiService') return { broadcast: broadcastSpy } as any
        if (name === 'CacheService') {
          return { getPersist: () => undefined, setPersist: () => undefined } as any
        }
        if (name === 'PreferenceService') {
          return { get: () => [], set: vi.fn() } as any
        }
        return container.get(name)
      })

      const rpcContext = { senderId: 'win-1', signal: new AbortController().signal } as any

      try {
        await activeSandbox._doInit()
        await activeHost._doInit()
        await activeRegistry._doInit()
        await activeManager._doInit()

        const p1 = await activeManager.previewInstall({ kind: 'local_dir', target: pkgV1 }, 'win-1')
        await activeManager.confirmInstall(p1.previewId, 'win-1', {
          approvedPermissions: ['cap.cache.get', 'cap.cache.set']
        })

        // Hold an in-flight v1 call at capabilityRouter.invoke until replacement finishes/rolls back.
        const origInvoke = activeHost.capabilityRouter.invoke.bind(activeHost.capabilityRouter)
        let signalDrainEntered!: () => void
        const drainEntered = new Promise<void>((r) => {
          signalDrainEntered = r
        })
        let releaseDrain!: () => void
        const drainGate = new Promise<void>((r) => {
          releaseDrain = r
        })
        vi.spyOn(activeHost.capabilityRouter, 'invoke').mockImplementation(async (method, params, caller, signal) => {
          if (
            caller.pluginId === 'rev-isolated-plugin' &&
            method === 'cap.cache.get' &&
            (params as { key?: string }).key === 'drain-wait'
          ) {
            signalDrainEntered()
            await drainGate
          }
          return origInvoke(method, params, caller, signal)
        })

        const gen1 = activeRegistry.getPlugin('rev-isolated-plugin')!.generation
        const drainCall1 = pluginHandlers['plugin.rpc.call'](
          { pluginId: 'rev-isolated-plugin', path: ['slowDrain'], input: {} },
          rpcContext
        )
        await drainEntered

        let gen1GrantsDuringV2Setup: string[] = []
        const origActivate = activeHost.activatePlugin.bind(activeHost)
        vi.spyOn(activeHost, 'activatePlugin').mockImplementationOnce(async (target, gen, signal) => {
          gen1GrantsDuringV2Setup = [...activeHost.getPluginPolicy('rev-isolated-plugin', gen1).capabilityGrants]
          return origActivate(target, gen, signal)
        })

        // Same version ('1.0.0') + same entryPath ('./server.mjs'), broken v2 removes cap.cache.set & adds cap.storage.kv.set.
        const p2Broken = await activeManager.previewInstall({ kind: 'local_dir', target: pkgV2Broken }, 'win-1')
        await expect(
          activeManager.confirmInstall(p2Broken.previewId, 'win-1', {
            approvedPermissions: ['cap.cache.get', 'cap.storage.kv.set']
          })
        ).rejects.toThrow(/broken same-version setup/i)
        // Staged KV write from failed candidate setup must never land in SQLite.
        expect(pluginStorageService.getKv('rev-isolated-plugin', 'staged-fail')).toBeUndefined()
        // During broken v2 activation, outgoing gen1 lost revoked cap.cache.set immediately and never got cap.storage.kv.set.
        expect(gen1GrantsDuringV2Setup).not.toContain('cap.cache.set')
        expect(gen1GrantsDuringV2Setup).not.toContain('cap.storage.kv.set')
        // After broken v2 rollback completes, gen1 regains its intact v1 policy.
        expect(activeHost.getPluginPolicy('rev-isolated-plugin', gen1).capabilityGrants).toContain('cap.cache.set')
        releaseDrain()
        await expect(drainCall1).resolves.toMatchObject({ ok: false, error: { code: 'CANCELLED' } })

        // Narrow v1 to ['cap.cache.get'] before expanding to v2 so upgrade runs with graceful draining (no revokeImmediate).
        await activeManager.revokeGrants('rev-isolated-plugin', { permissions: ['cap.cache.set'] })

        // Re-set gate for valid same-version, same-entryPath replacement with grant expansion & staged setup commit.
        let signalDrain2Entered!: () => void
        const drain2Entered = new Promise<void>((r) => {
          signalDrain2Entered = r
        })
        let releaseDrain2!: () => void
        const drain2Gate = new Promise<void>((r) => {
          releaseDrain2 = r
        })
        vi.spyOn(activeHost.capabilityRouter, 'invoke').mockImplementation(async (method, params, caller, signal) => {
          if (
            caller.pluginId === 'rev-isolated-plugin' &&
            method === 'cap.cache.get' &&
            (params as { key?: string }).key === 'drain-wait'
          ) {
            signalDrain2Entered()
            await drain2Gate
          }
          return origInvoke(method, params, caller, signal)
        })

        const drainCall2 = pluginHandlers['plugin.rpc.call'](
          { pluginId: 'rev-isolated-plugin', path: ['slowDrain'], input: {} },
          rpcContext
        )
        await drain2Entered

        const p2Good = await activeManager.previewInstall({ kind: 'local_dir', target: pkgV2Good }, 'win-1')
        await activeManager.confirmInstall(p2Good.previewId, 'win-1', {
          approvedPermissions: ['cap.cache.get', 'cap.storage.kv.set']
        })
        expect(pluginStorageService.getKv('rev-isolated-plugin', 'staged-ok')?.value).toBe('committed-atomically')

        // Even AFTER cutover replaced packagesRoot/rev-isolated-plugin, outgoing v1 still dynamically imports v1-helper
        // and never gets v2's cap.storage.kv.set!
        releaseDrain2()
        expect(await drainCall2).toEqual({
          ok: true,
          data: { helper: 'v1-helper', cacheSetAllowed: false, kvSetAllowed: false }
        })

        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'rev-isolated-plugin', path: ['readHelper'], input: {} },
            rpcContext
          )
        ).toEqual({ ok: true, data: { helper: 'v2-helper' } })
      } finally {
        await activeManager._doStop().catch(() => undefined)
        await activeRegistry._doStop().catch(() => undefined)
        await activeHost._doStop().catch(() => undefined)
        await activeSandbox._doStop().catch(() => undefined)
        BaseService.resetInstances()
      }
    }
  )

  it.skipIf(!new SandboxManager().getHostSupport().supported)(
    'validates IPC entityScopes sender & boundaries, holds updating across suspended rollback, and supports manual plugin.retry',
    async () => {
      ensureSandboxPluginBundle()
      await manager._doStop()
      await registry._doStop()
      BaseService.resetInstances()

      const pkgV1 = path.join(tempRoot, 'ipc-retry-v1')
      writeFile(
        pkgV1,
        'plugin.json',
        JSON.stringify({
          name: 'ipc-retry-plugin',
          version: '1.0.0',
          extensions: {
            'com.cherryai.studio': {
              entry: { server: './server.mjs' },
              permissions: ['cap.storage.entity.get', 'cap.storage.entity.set']
            }
          }
        })
      )
      writeFile(
        pkgV1,
        'server.mjs',
        `import { defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = {
  ping: oc.input(anySchema),
  entityTouch: oc.input(anySchema),
  crashNow: oc.input(anySchema)
}
export default defineServerPlugin({
  id: 'ipc-retry-plugin',
  setup(ctx) {
    const os = implement(contract).$context()
    ctx.registerRpcRouter(os.router({
      ping: os.ping.handler(async () => ({ version: ctx.version })),
      entityTouch: os.entityTouch.handler(async ({ input }) => {
        if (input.write) {
          return await ctx.storage.entity.set('session', input.sessionId, 'notes', 'k', { v: 1 })
        }
        return (await ctx.storage.entity.get('session', input.sessionId, 'notes', 'k')) ?? null
      }),
      crashNow: os.crashNow.handler(async () => {
        setImmediate(() => { throw new Error('intentional worker crash') })
        return await new Promise(() => {})
      })
    }))
  }
})
`
      )

      const pkgV2Broken = path.join(tempRoot, 'ipc-retry-v2-broken')
      fs.cpSync(pkgV1, pkgV2Broken, { recursive: true })
      writeFile(
        pkgV2Broken,
        'plugin.json',
        JSON.stringify({
          name: 'ipc-retry-plugin',
          version: '2.0.0',
          extensions: {
            'com.cherryai.studio': {
              entry: { server: './server.mjs' }
            }
          }
        })
      )
      writeFile(
        pkgV2Broken,
        'server.mjs',
        "export default { id: 'ipc-retry-plugin', setup() { throw new Error('broken v2 setup') } }\n"
      )

      const container = application.getContainer()
      const bundleDir = fs.realpathSync(path.resolve('out/sandbox-plugin'))
      const realTempRoot = fs.realpathSync(tempRoot)
      const sandboxTemp = path.join(realTempRoot, 'ir-sandbox-tmp')
      const runtimeDir = path.join(realTempRoot, 'ir-runtime')
      const packagesRoot = path.join(realTempRoot, 'ir-packages')
      fs.mkdirSync(sandboxTemp, { recursive: true })
      fs.mkdirSync(runtimeDir, { recursive: true })
      fs.mkdirSync(packagesRoot, { recursive: true })

      let activeSandbox!: SandboxService
      let activeHost!: PluginHostService
      let activeRegistry!: PluginRegistryService
      let activeManager!: PluginManagerService

      vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'app.exe_file'
            ? fs.realpathSync(process.execPath)
            : key === 'app.sandbox_plugin.dir'
              ? bundleDir
              : key === 'feature.sandbox.temp'
                ? sandboxTemp
                : key === 'feature.plugins.packages'
                  ? packagesRoot
                  : key === 'feature.plugins.runtime'
                    ? runtimeDir
                    : key === 'feature.plugins.staging'
                      ? path.join(realTempRoot, 'ir-staging')
                      : key === 'feature.plugins.data'
                        ? path.join(realTempRoot, 'ir-data')
                        : key === 'feature.plugins.cache'
                          ? path.join(realTempRoot, 'ir-cache')
                          : key === 'feature.plugins.user_assets'
                            ? path.join(realTempRoot, 'ir-user-assets')
                            : path.join(realTempRoot, key)
        return filename ? path.join(base, filename) : base
      })

      vi.spyOn(application, 'get').mockImplementation((name: string) => {
        if (name === 'SandboxService') return activeSandbox
        if (name === 'PluginHostService') return activeHost
        if (name === 'PluginRegistryService') return activeRegistry
        if (name === 'PluginManagerService') return activeManager
        if (name === 'McpRuntimeService') {
          return {
            stopServer: async () => undefined,
            removeServer: removeServerSpy,
            cleanupRemovedServer: cleanupRemovedServerSpy
          } as any
        }
        if (name === 'McpCatalogService') return { refreshTools: refreshToolsSpy } as any
        if (name === 'IpcApiService') return { broadcast: broadcastSpy } as any
        if (name === 'CacheService') {
          return { getPersist: () => undefined, setPersist: () => undefined } as any
        }
        if (name === 'PreferenceService') {
          return { get: () => [], set: vi.fn() } as any
        }
        return container.get(name)
      })

      const bootStack = async () => {
        activeSandbox = new SandboxService()
        activeHost = new PluginHostService({
          sandboxService: activeSandbox,
          proxyService: {
            appliedProxyKey: 'direct||',
            createScopedDispatcher: (opts) =>
              createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
            resolveActiveUpstreamProxyUrl: async () => undefined
          },
          pluginsRoot: packagesRoot,
          sandboxPluginDir: bundleDir,
          storageDir: runtimeDir
        })
        activeRegistry = new PluginRegistryService({
          hostService: activeHost,
          lifecycleConfig: { retireWaitMs: 300, crashWindowMs: 60_000, maxCrashesInWindow: 1 }
        })
        activeManager = new PluginManagerService()
        await activeSandbox._doInit()
        await activeHost._doInit()
        await activeRegistry._doInit()
        await activeManager._doInit()
      }

      const stopStack = async () => {
        await activeManager._doStop()
        await activeRegistry._doStop()
        await activeHost._doStop()
        await activeSandbox._doStop()
        BaseService.resetInstances()
      }

      const rpcContext = { senderId: 'win-1', signal: new AbortController().signal } as any

      try {
        await bootStack()
        dbh.db
          .insert(agentWorkspaceTable)
          .values({ id: 'ws-ir', name: 'IR WS', path: path.join(realTempRoot, 'ws-ir'), type: 'user', orderKey: 'a0' })
          .onConflictDoNothing()
          .run()
        dbh.db
          .insert(agentSessionTable)
          .values([
            { id: 'sess-ir-1', workspaceId: 'ws-ir', name: 'S1', orderKey: 'a0' },
            { id: 'sess-ir-other', workspaceId: 'ws-ir', name: 'S2', orderKey: 'a1' }
          ])
          .onConflictDoNothing()
          .run()

        const p1 = await activeManager.previewInstall({ kind: 'local_dir', target: pkgV1 }, 'win-1')
        await activeManager.confirmInstall(p1.previewId, 'win-1', {
          approvedPermissions: ['cap.storage.entity.get', 'cap.storage.entity.set']
        })

        // #5: IPC entityScopes requires valid senderId and isolates authorized vs unrelated sessions.
        await expect(
          pluginHandlers['plugin.rpc.call'](
            {
              pluginId: 'ipc-retry-plugin',
              path: ['entityTouch'],
              input: { write: true, sessionId: 'sess-ir-1' },
              entityScopes: { session: ['sess-ir-1'] }
            },
            { senderId: null, signal: new AbortController().signal } as any
          )
        ).rejects.toMatchObject({ code: IpcErrorCode.FORBIDDEN_SENDER })

        expect(
          await pluginHandlers['plugin.rpc.call'](
            {
              pluginId: 'ipc-retry-plugin',
              path: ['entityTouch'],
              input: { write: true, sessionId: 'sess-ir-1' },
              entityScopes: { session: ['sess-ir-1'] }
            },
            rpcContext
          )
        ).toMatchObject({ ok: true, data: { revision: 1 } })

        expect(
          await pluginHandlers['plugin.rpc.call'](
            {
              pluginId: 'ipc-retry-plugin',
              path: ['entityTouch'],
              input: { write: false, sessionId: 'sess-ir-other' },
              entityScopes: { session: ['sess-ir-1'] }
            },
            rpcContext
          )
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

        expect(
          await pluginHandlers['plugin.rpc.call'](
            {
              pluginId: 'ipc-retry-plugin',
              path: ['entityTouch'],
              input: { write: false, sessionId: 'sess-ir-1' }
            },
            rpcContext
          )
        ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

        // #3: Restart dormant, suspend v1 setup, trigger broken v2 upgrade, pause inside rollback before finishReplacementRollback,
        // and prove concurrent RPC neither activates failed v2 nor fails ENOENT, while post-rollback RPC activates intact v1.
        await stopStack()
        await bootStack()

        const origActivate = activeHost.activatePlugin.bind(activeHost)
        let signalV1Setup!: () => void
        const v1Setup = new Promise<void>((r) => {
          signalV1Setup = r
        })
        let releaseV1Setup!: () => void
        const v1Gate = new Promise<void>((r) => {
          releaseV1Setup = r
        })
        vi.spyOn(activeHost, 'activatePlugin').mockImplementationOnce(async (target, gen, signal) => {
          const res = await origActivate(target, gen, signal)
          signalV1Setup()
          await v1Gate
          return res
        })

        const origFinishRollback = activeRegistry.finishReplacementRollback.bind(activeRegistry)

        const suspendedRpc = pluginHandlers['plugin.rpc.call'](
          { pluginId: 'ipc-retry-plugin', path: ['ping'], input: {} },
          rpcContext
        )
        await v1Setup

        const p2 = await activeManager.previewInstall({ kind: 'local_dir', target: pkgV2Broken }, 'win-1')
        // Verify concurrent RPC arriving right before finishReplacementRollback sees 'updating' + 'dormant', does not activate v2.
        let sawUpdatingBeforeRelease = false
        let concurrentDuringRollback!: Promise<unknown>
        activeRegistry.finishReplacementRollback = (id: string, state: 'installed-enabled' | 'installed-disabled') => {
          sawUpdatingBeforeRelease = activeRegistry.getPlugin(id)?.installState === 'updating'
          concurrentDuringRollback = pluginHandlers['plugin.rpc.call'](
            { pluginId: 'ipc-retry-plugin', path: ['ping'], input: {} },
            rpcContext
          )
          return origFinishRollback(id, state)
        }

        await expect(activeManager.confirmInstall(p2.previewId, 'win-1')).rejects.toThrow(/broken v2 setup/i)
        expect(sawUpdatingBeforeRelease).toBe(true)
        await expect(concurrentDuringRollback).resolves.toMatchObject({ ok: false })
        releaseV1Setup()
        await expect(suspendedRpc).resolves.toMatchObject({ ok: false })

        // Post-rollback RPC activates intact v1 cleanly.
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'ipc-retry-plugin', path: ['ping'], input: {} },
            rpcContext
          )
        ).toEqual({ ok: true, data: { version: '1.0.0' } })

        // #11: Repeated crash puts plugin into 'faulted'; pluginHandlers['plugin.retry'] recovers it to 'dormant'.
        await pluginHandlers['plugin.rpc.call'](
          { pluginId: 'ipc-retry-plugin', path: ['crashNow'], input: {} },
          rpcContext
        )
        await vi.waitFor(() => {
          expect(activeRegistry.getPlugin('ipc-retry-plugin')?.runtimeState).toBe('faulted')
        })

        const retried = await pluginHandlers['plugin.retry']({ pluginId: 'ipc-retry-plugin' }, rpcContext)
        expect(retried.runtimeState).toBe('dormant')
        expect(
          await pluginHandlers['plugin.rpc.call'](
            { pluginId: 'ipc-retry-plugin', path: ['ping'], input: {} },
            rpcContext
          )
        ).toEqual({ ok: true, data: { version: '1.0.0' } })
      } finally {
        await stopStack().catch(() => undefined)
      }
    }
  )
})
