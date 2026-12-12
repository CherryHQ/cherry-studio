import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { SandboxManager } from '@cherrystudio/sandbox'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { resolvePluginSkillFolderName, skillService } from '@main/ai/skills/SkillService'
import { BaseService } from '@main/core/lifecycle'
import { pluginHandlers } from '@main/ipc/handlers/plugin'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { PluginHostService } from '@main/services/plugins/runtime/PluginHostService'
import { ensureSandboxPluginBundle } from '@main/services/plugins/sandboxEntries/__tests__/ensureSandboxPluginBundle'
import { createScopedProxyDispatcher } from '@main/services/proxy/NodeProxyBackend'
import { SandboxService } from '@main/services/SandboxService'
import type { McpServer } from '@shared/data/types/mcpServer'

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
  setupTestDatabase()
  let tempRoot: string
  let manager: PluginManagerService
  let registry: PluginRegistryService
  let stopServerSpy: ReturnType<typeof vi.fn>
  let removeServerSpy: ReturnType<typeof vi.fn>
  let cleanupRemovedServerSpy: ReturnType<typeof vi.fn>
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
    cleanupRemovedServerSpy = vi.fn().mockResolvedValue(undefined)
    clearToolsCacheSpy = vi.fn()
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
          removeServer: removeServerSpy,
          cleanupRemovedServer: cleanupRemovedServerSpy
        }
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
      .mockImplementationOnce(async (pluginId, desired, enabled) => {
        swapped.resolve(undefined)
        await proceed.promise
        return origPrepare(pluginId, desired, enabled)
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
    const docsV1 = v1Servers.find((s) => s.reference === 'plugin:acme-tools:docs')!
    const runnerV1 = v1Servers.find((s) => s.reference === 'plugin:acme-tools:runner')!
    expect(docsV1).toBeDefined()
    expect(runnerV1).toBeDefined()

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
        if (name === 'McpCatalogService') return { clearSharedToolsCache: clearToolsCacheSpy } as any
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
        const installed1 = await activeManager.confirmInstall(preview1.previewId, 'win-1')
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
        await pluginHandlers['plugin.rpc.call'](
          { pluginId: 'prod-server-demo', path: ['putKv'], input: { key: 'persisted', value: 'yes' } },
          rpcContext
        )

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
        if (name === 'McpCatalogService') return { clearSharedToolsCache: clearToolsCacheSpy } as any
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

        // 1. Fresh install persists schema-validated grantsJson in SQLite and exposes preview serverGrants
        const preview1 = await pluginHandlers['plugin.install.preview'](
          { kind: 'local_dir', target: pkgV1 },
          rpcContext
        )
        expect(preview1.serverGrants).toEqual({
          requestedPermissions: ['cap.cache.get', 'cap.cache.set'],
          requestedNetworkHosts: [],
          addedPermissions: ['cap.cache.get', 'cap.cache.set'],
          addedNetworkHosts: []
        })

        const installed1 = await pluginHandlers['plugin.install.confirm']({ previewId: preview1.previewId }, rpcContext)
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
})
