import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { McpServer } from '@modelcontextprotocol/server'
import { setupTestDatabase } from '@test-helpers/db'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { net } from 'electron'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSkillTable } from '@data/db/schemas/agentSkill'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { registerSkillMarketplace } from '@main/ai/mcp/servers/skills'
import { SkillInstaller } from '@main/ai/skills/SkillInstaller'
import { skillService } from '@main/ai/skills/SkillService'
import { BaseService } from '@main/core/lifecycle'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { PluginError } from '@main/utils/markdownParser'
import * as remoteFetch from '@main/utils/remoteFetch'
import type * as ShellEnvModule from '@main/utils/shellEnv'
import { SkillImportError } from '@main/utils/skillErrors'
import { resolvePluginSkillFolderName } from '@main/utils/skillNaming'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import { skillErrorCodes } from '@shared/ipc/errors/skill'
import type { MarketplaceSkillDetail } from '@shared/types/skillMarketplace'
import { marketplaceSkillNamespace } from '@shared/utils/cherrySkillMarketplace'

import type * as SkillRemoteSourceModule from '../skillRemoteSource'

vi.mock('@main/utils/shellEnv', async (importOriginal) => ({
  ...(await importOriginal<typeof ShellEnvModule>()),
  getShellEnv: vi.fn().mockResolvedValue({})
}))

vi.mock('../skillInstallArchive', async (importOriginal) => {
  const actual = await importOriginal<typeof skillInstallArchive>()
  return {
    ...actual,
    createTempDir: vi.fn(actual.createTempDir),
    extractZip: vi.fn(actual.extractZip)
  }
})

import * as skillInstallArchive from '../skillInstallArchive'

vi.mock('../skillRemoteSource', async (importOriginal) => {
  const actual = await importOriginal<typeof SkillRemoteSourceModule>()
  return {
    ...actual,
    fetchRemoteSkill: vi.fn(actual.fetchRemoteSkill)
  }
})

import { deriveDeterministicPluginId } from '../../package/containment'
import { PluginManagerService } from '../../PluginManagerService'
import { getMarketplaceSkill, listMarketplaceSkills } from '../cherrySkillMarketplace'
import {
  applyLegacySkillRemoteUpdate,
  checkLegacySkillRemoteUpdate,
  importSystemSkill,
  installMarketplaceSkill,
  installRemoteSkill,
  installSkillFromDirectory,
  installSkillFromZip,
  installSubscriptionSkill
} from '../PluginSkillDistribution'
import * as skillRemoteSource from '../skillRemoteSource'

const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SKILL_ID_2 = '22222222-2222-4222-8222-222222222222'

describe('PluginSkillDistribution (SQLite + PluginManagerService integration)', () => {
  const dbh = setupTestDatabase()
  let tempRoot: string
  let manager: PluginManagerService
  let registry: PluginRegistryService
  let persistStore: Record<string, unknown>

  async function createTempDir(prefix: string): Promise<string> {
    return fs.promises.mkdtemp(path.join(tempRoot, prefix))
  }

  async function seedAgent(): Promise<void> {
    await dbh.db.insert(agentTable).values({
      id: AGENT_ID,
      type: 'claude-code',
      name: 'Test Agent',
      instructions: 'You are helpful.',
      model: null,
      orderKey: 'a0'
    })
  }

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'plugin-skill-dist-'))
    persistStore = {}

    registry = new PluginRegistryService()
    registry.registerProtectedDataPathsProvider(() => [])
    manager = new PluginManagerService()

    const actualSkillInstallArchive = await vi.importActual<typeof skillInstallArchive>('../skillInstallArchive')
    vi.mocked(skillInstallArchive.extractZip).mockImplementation(actualSkillInstallArchive.extractZip)
    vi.mocked(skillInstallArchive.createTempDir).mockImplementation(actualSkillInstallArchive.createTempDir)

    const container = application.getContainer()
    const resolveService = (name: string) => {
      if (name === 'PluginRegistryService') return registry
      if (name === 'PluginManagerService') return manager
      if (name === 'McpRuntimeService') {
        return {
          reconcilePluginServers: vi.fn().mockResolvedValue(undefined),
          removePluginServers: (_id: string, commit: () => Promise<unknown>) => commit()
        }
      }
      if (name === 'IpcApiService') return { broadcast: vi.fn() }
      if (name === 'CacheService') {
        return {
          getPersist: (key: string) => persistStore[key],
          setPersist: (key: string, val: unknown) => {
            persistStore[key] = val
          }
        }
      }
      if (name === 'PreferenceService') {
        return {
          get: (key: string) => {
            if (key === 'agent.skills.external_export.enabled') return false

            return undefined
          },
          set: vi.fn()
        }
      }
      return container.get(name)
    }

    vi.spyOn(application, 'get').mockImplementation((name: string) => resolveService(name) as never)
    vi.spyOn(application, 'getOptional').mockImplementation((name: string) => {
      throw new Error(`[ServiceContainer] Unexpected getOptional(${name})`)
    })
    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      const roots: Record<string, string> = {
        'sys.home': path.join(tempRoot, 'home'),
        'feature.plugins.packages': path.join(tempRoot, 'plugins', 'packages'),
        'feature.plugins.staging': path.join(tempRoot, 'plugins', 'staging'),
        'feature.plugins.data': path.join(tempRoot, 'plugins', 'data'),
        'feature.plugins.cache': path.join(tempRoot, 'plugins', 'cache'),
        'feature.plugins.user_assets': path.join(tempRoot, 'plugins', 'user-assets'),
        'feature.agents.skills': path.join(tempRoot, 'skills'),
        'feature.agents.claude.skills': path.join(tempRoot, 'claude-skills'),
        'external.agents.skills': path.join(tempRoot, 'external-skills'),
        'feature.agents.skills.install.temp': path.join(tempRoot, 'skill-temp')
      }
      const base = roots[key] ?? path.join(tempRoot, key)
      return filename ? path.join(base, filename) : base
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.mocked(net.fetch).mockReset()
    await fs.promises.rm(tempRoot, { recursive: true, force: true })
  })

  describe('installRemoteSkill', () => {
    it('routes remote install through PluginManagerService, enforces plugin ownership, and cleans up on uninstall', async () => {
      const fetchedRoot = await createTempDir('remote-fetch-')
      const skillDir = path.join(fetchedRoot, 'writer')
      await fs.promises.mkdir(path.join(skillDir, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: writer\ndescription: Remote writer skill\nversion: 1.0.0\n---\n# Writer\n'
      )
      await fs.promises.writeFile(path.join(skillDir, 'scripts', 'run.sh'), 'echo v1\n')
      const expectedHash = await new SkillInstaller().computeContentHash(skillDir)
      const onInstalled = vi.fn()
      const sourceUrl = 'https://skills.sh/owner/repo/writer'
      vi.mocked(skillRemoteSource.fetchRemoteSkill).mockResolvedValueOnce({
        tempDir: fetchedRoot,
        skillDir,
        sourceUrl,
        onInstalled
      })

      const installed = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/writer' })

      expect(onInstalled).toHaveBeenCalledOnce()
      await expect(fs.promises.access(fetchedRoot)).rejects.toThrow()
      expect(installed).toMatchObject({
        name: 'writer',
        source: 'plugin',
        sourcePluginSkillPath: '.',
        sourceUrl,
        contentHash: expectedHash,
        version: '1.0.0'
      })
      expect(installed.sourcePluginId).toBeTruthy()
      const pluginId = installed.sourcePluginId!
      expect(fs.existsSync(path.join(tempRoot, 'skills')) ? fs.readdirSync(path.join(tempRoot, 'skills')) : []).toEqual(
        []
      )
      expect(fs.realpathSync(skillService.getInstalledSkillDirectory(installed))).toBe(
        fs.realpathSync(application.getPath('feature.plugins.packages', pluginId))
      )
      expect(pluginInstallationService.getById(pluginId)).toMatchObject({
        id: pluginId,
        source: 'remote',
        sourceUrl
      })

      await expect(skillService.uninstall(installed.id)).rejects.toThrow(new RegExp(`managed by plugin "${pluginId}"`))
      await manager.uninstall(pluginId)
      expect(pluginInstallationService.getById(pluginId)).toBeNull()
      expect(agentGlobalSkillService.getById(installed.id)).toBeNull()
    })

    it.each(['fresh', 'skill disabled', 'plugin disabled'])(
      'reports effective availability through install_skill (%s)',
      async (scenario) => {
        await seedAgent()
        const rawUrl = 'https://raw.githubusercontent.com/owner/repo/refs/heads/main/skills/demo/SKILL.md'
        vi.mocked(skillRemoteSource.fetchRemoteSkill).mockImplementation(async () => {
          const fetchedRoot = await createTempDir('remote-gh-')
          const skillDir = path.join(fetchedRoot, 'demo')
          await fs.promises.mkdir(skillDir, { recursive: true })
          await fs.promises.writeFile(
            path.join(skillDir, 'SKILL.md'),
            '---\nname: Demo\ndescription: GitHub skill\nversion: 1.0.0\n---\n# Demo\n'
          )
          return { tempDir: fetchedRoot, skillDir, sourceUrl: rawUrl }
        })

        const client = await connectMcpTestClient(() => {
          const server = new McpServer({ name: CHERRY_MCP_SERVER.EXTENSIONS, version: '1.0.0' })
          registerSkillMarketplace(server, AGENT_ID)
          return withComponentPreferences(server, CHERRY_MCP_SERVER.EXTENSIONS)
        })
        const install = () =>
          client.callTool({ name: 'install_skill', arguments: { install_source: `github:${rawUrl}` } })
        try {
          await client.callTool({ name: 'search_skills', arguments: { query: rawUrl } })
          const first = await install()
          expect(first.isError).toBeFalsy()
          const [skill] = await skillService.list()
          const pluginId = skill.sourcePluginId!
          if (scenario === 'skill disabled') agentGlobalSkillService.updateGlobalEnabled(skill.id, false)
          if (scenario === 'plugin disabled') await manager.setEnabled(pluginId, false)

          const result = scenario === 'fresh' ? first : await install()
          expect(result.isError).toBeFalsy()
          expect(pluginComponentService.getByTarget('skill', skill.id)?.enabled).toBe(scenario !== 'skill disabled')
          expect(pluginInstallationService.getById(pluginId)?.installState).toBe(
            scenario === 'plugin disabled' ? 'installed-disabled' : 'installed-enabled'
          )
          expect(agentGlobalSkillService.getById(skill.id)?.isGlobalEnabled).toBe(scenario === 'fresh')
          const catalog = await skillService.list({ agentId: AGENT_ID })
          const [{ text }] = result.content as Array<{ text: string }>
          if (scenario === 'fresh') {
            expect(catalog).toMatchObject([{ id: skill.id, isEnabled: true }])
            expect(text).toContain('and enabled for this agent')
          } else {
            expect(catalog).toEqual([])
            expect(text).not.toContain('enabled for this agent')
            expect(text).toContain('not active for this agent: currently disabled in Settings')
          }
        } finally {
          await client.close()
        }
      }
    )

    it('updates the same plugin and skill row when switching between blob and canonical raw GitHub URLs', async () => {
      const rawUrl = 'https://raw.githubusercontent.com/owner/repo/refs/heads/main/skills/demo/SKILL.md'
      vi.mocked(skillRemoteSource.fetchRemoteSkill).mockImplementation(async () => {
        const fetchedRoot = await createTempDir('remote-gh-')
        const skillDir = path.join(fetchedRoot, 'demo')
        await fs.promises.mkdir(skillDir, { recursive: true })
        await fs.promises.writeFile(
          path.join(skillDir, 'SKILL.md'),
          '---\nname: Demo\ndescription: GitHub skill\nversion: 1.0.0\n---\n# Demo\n'
        )
        return { tempDir: fetchedRoot, skillDir, sourceUrl: rawUrl }
      })

      const first = await installRemoteSkill(manager, {
        installSource: 'github:https://github.com/owner/repo/blob/main/skills/demo/SKILL.md'
      })
      const second = await installRemoteSkill(manager, {
        installSource: `github:${rawUrl}`
      })

      expect(second.id).toBe(first.id)
      expect(second.sourcePluginId).toBe(first.sourcePluginId)
      expect(second.sourceUrl).toBe(rawUrl)
    })
  })

  describe('installSkillFromZip and installSkillFromDirectory', () => {
    it('classifies a real ZIP without SKILL.md and preserves the extraction path without DB writes', async () => {
      const zipPath = path.join(tempRoot, 'no-skill.zip')
      const zip = new JSZip()
      zip.file('paper-pilot-main/README.md', Buffer.from('# Readme'))
      await fs.promises.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

      const zipTempDir = path.join(tempRoot, 'zip-install-custom')
      await fs.promises.mkdir(zipTempDir, { recursive: true })
      vi.mocked(skillInstallArchive.createTempDir).mockResolvedValueOnce(zipTempDir)

      const error = await installSkillFromZip(manager, { zipFilePath: zipPath }).catch((err: unknown) => err)
      expect(error).toBeInstanceOf(SkillImportError)
      expect(error).toMatchObject({
        code: 'SKILL_DIRECTORY_NOT_FOUND',
        message: `No skill directory found in ${zipTempDir}`
      })
      expect(dbh.db.select().from(agentGlobalSkillTable).all()).toEqual([])
      expect(pluginInstallationService.listAll()).toEqual([])
    })

    it.each(['root', 'nested'] as const)(
      'installs a real %s ZIP into plugin_installation and projected agent_global_skill',
      async (layout) => {
        const name = `import-${layout}`
        const zipPath = path.join(tempRoot, `${layout}.zip`)
        const zip = new JSZip()
        zip.file(
          layout === 'root' ? 'SKILL.md' : `${name}/SKILL.md`,
          Buffer.from(`---\nname: ${name}\ndescription: Import fixture\n---\n# Skill`)
        )
        await fs.promises.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

        const installed = await installSkillFromZip(manager, { zipFilePath: zipPath })

        expect(installed.name).toBe(name)
        expect(installed.source).toBe('plugin')
        expect(installed.sourcePluginId).toBeTruthy()
        expect(installed.sourcePluginSkillPath).toBeTruthy()
        expect(
          fs.existsSync(path.join(tempRoot, 'skills')) ? fs.readdirSync(path.join(tempRoot, 'skills')) : []
        ).toEqual([])
        expect(installed.sourceUrl).toBe(pathToFileURL(await fs.promises.realpath(zipPath)).href)
        expect(pluginInstallationService.getById(installed.sourcePluginId!)).toMatchObject({
          source: 'archive'
        })
        expect(
          fs
            .realpathSync(skillService.getInstalledSkillDirectory(installed))
            .startsWith(fs.realpathSync(application.getPath('feature.plugins.packages', installed.sourcePluginId!)))
        ).toBe(true)
        expect(fs.existsSync(path.join(skillService.getInstalledSkillDirectory(installed), 'SKILL.md'))).toBe(true)

        await manager.uninstall(installed.sourcePluginId!)
        expect(agentGlobalSkillService.getById(installed.id)).toBeNull()
      }
    )

    it('uses canonical ZIP path provenance for symlinks and installs repo zipballs within per-skill limits', async () => {
      const realZipPath = path.join(tempRoot, 'source.zip')
      const linkedZipPath = path.join(tempRoot, 'linked.zip')
      const zip = new JSZip()
      zip.file('repo-main/skills/demo/SKILL.md', Buffer.from('---\nname: repo-demo\ndescription: Repo zipball\n---\n'))
      await fs.promises.writeFile(realZipPath, await zip.generateAsync({ type: 'nodebuffer' }))
      await fs.promises.symlink(realZipPath, linkedZipPath)

      const installed = await installSkillFromZip(manager, { zipFilePath: linkedZipPath })
      const canonicalZipPath = await fs.promises.realpath(realZipPath)
      expect(installed.sourceUrl).toBe(pathToFileURL(canonicalZipPath).href)
      expect(pluginInstallationService.getById(installed.sourcePluginId!)).toMatchObject({
        source: 'archive',
        sourceUrl: pathToFileURL(canonicalZipPath).href
      })
    })

    it.each(['file.txt', 'directory.zip'])('classifies %s as an invalid ZIP input', async (name) => {
      const zipFilePath = path.join(tempRoot, name)
      if (name === 'file.txt') await fs.promises.writeFile(zipFilePath, 'file')
      else await fs.promises.mkdir(zipFilePath)

      const error = await installSkillFromZip(manager, { zipFilePath }).catch((err: unknown) => err)
      expect(error).toBeInstanceOf(SkillImportError)
      expect(error).toMatchObject({ code: 'INVALID_ZIP_FILE' })
    })

    it.each(['empty', 'parent-only'])(
      'rejects a %s directory without recursively discovering a descriptor',
      async (layout) => {
        const directoryPath = path.join(tempRoot, layout)
        await fs.promises.mkdir(directoryPath, { recursive: true })
        if (layout === 'parent-only') {
          await fs.promises.mkdir(path.join(directoryPath, 'child'), { recursive: true })
          await fs.promises.writeFile(path.join(directoryPath, 'child', 'SKILL.md'), '---\nname: child\n---')
        }

        const error = await installSkillFromDirectory(manager, { directoryPath }).catch((err: unknown) => err)
        expect(error).toBeInstanceOf(PluginError)
        expect(error).toMatchObject({ type: 'FILE_NOT_FOUND' })
        expect(dbh.db.select().from(agentGlobalSkillTable).all()).toEqual([])
      }
    )

    it.each(['missing', 'file'])('classifies an unavailable %s directory', async (layout) => {
      const directoryPath = path.join(tempRoot, layout)
      if (layout === 'file') await fs.promises.writeFile(directoryPath, 'file')

      const error = await installSkillFromDirectory(manager, { directoryPath }).catch((err: unknown) => err)
      expect(error).toBeInstanceOf(SkillImportError)
      expect(error).toMatchObject({ code: 'DIRECTORY_NOT_FOUND', message: `Directory not found: ${directoryPath}` })
    })

    it('rejects installing from inside managed skill or plugin package directories', async () => {
      const managedSkillDir = application.getPath('feature.agents.skills', 'inside-skill')
      await fs.promises.mkdir(managedSkillDir, { recursive: true })
      await fs.promises.writeFile(path.join(managedSkillDir, 'SKILL.md'), '---\nname: inside\n---')

      await expect(installSkillFromDirectory(manager, { directoryPath: managedSkillDir })).rejects.toThrow(
        /managed storage directory/
      )
    })

    it('installs a valid local directory via PluginManagerService and cleans up on uninstall', async () => {
      const first = path.join(tempRoot, 'local-a')
      const second = path.join(tempRoot, 'local-b')
      await Promise.all([fs.promises.mkdir(first, { recursive: true }), fs.promises.mkdir(second, { recursive: true })])
      await fs.promises.writeFile(path.join(first, 'SKILL.md'), '---\nname: same-name\ndescription: First\n---')
      await fs.promises.writeFile(path.join(second, 'SKILL.md'), '---\nname: same-name\ndescription: Second\n---')

      const firstInstalled = await installSkillFromDirectory(manager, { directoryPath: first })
      const secondInstalled = await installSkillFromDirectory(manager, { directoryPath: second })

      expect(firstInstalled.source).toBe('plugin')
      expect(firstInstalled.sourcePluginId).not.toBe(secondInstalled.sourcePluginId)
      expect(firstInstalled.folderName).not.toBe(secondInstalled.folderName)
      expect(pluginInstallationService.getById(firstInstalled.sourcePluginId!)).toMatchObject({ source: 'local' })

      await manager.uninstall(firstInstalled.sourcePluginId!)
      expect(agentGlobalSkillService.getById(firstInstalled.id)).toBeNull()
      expect(agentGlobalSkillService.getById(secondInstalled.id)).not.toBeNull()
    })

    it('imports a directory with root SKILL.md and metadata-only plugin.json without leaking an orphan plugin row', async () => {
      const dir = path.join(tempRoot, 'skill-with-stray-manifest')
      await fs.promises.mkdir(dir, { recursive: true })
      await fs.promises.writeFile(
        path.join(dir, 'plugin.json'),
        JSON.stringify({ name: 'stray-plugin', version: '1.0.0' })
      )
      await fs.promises.writeFile(
        path.join(dir, 'SKILL.md'),
        '---\nname: stray-tolerant\ndescription: Works despite stray plugin.json\n---\n# Skill\n'
      )

      const installed = await installSkillFromDirectory(manager, { directoryPath: dir })

      expect(pluginInstallationService.getById('stray-plugin')).toBeNull()
      expect(installed.sourcePluginId).toBeTruthy()
      expect(installed.sourcePluginId).not.toBe('stray-plugin')
      expect(installed.name).toBe('stray-tolerant')
      expect(installed.sourcePluginSkillPath).toBe('.')

      // Cold restart catalog reconstruction preserves skills-only view and hydrated ID
      BaseService.resetInstances()
      const coldManager = new PluginManagerService()
      const catalog = await coldManager.listCatalog()
      const entry = catalog.find((item) => item.id === installed.sourcePluginId)
      expect(entry?.manifestSource).toBe('SKILL.md')
      expect(entry?.skills).toHaveLength(1)
      expect(entry?.skills[0]?.installedSkillId).toBe(installed.id)
    })

    it('rolls back without committing plugin_installation if fewer than minProjectedSkills are projected', async () => {
      const dir = path.join(tempRoot, 'skill-min-projected-guard')
      await fs.promises.mkdir(dir, { recursive: true })
      await fs.promises.writeFile(
        path.join(dir, 'SKILL.md'),
        '---\nname: guard-skill\ndescription: Guarded\n---\n# Guard\n'
      )

      const rollbackSpy = vi.fn().mockResolvedValue(undefined)
      const commitSpy = vi.fn().mockResolvedValue(undefined)
      const prepareSpy = vi.spyOn(skillService, 'preparePluginSkillsSync').mockResolvedValueOnce({
        skills: [],
        componentEntries: [],
        commit: commitSpy,
        rollback: rollbackSpy
      })

      try {
        await expect(installSkillFromDirectory(manager, { directoryPath: dir })).rejects.toThrow(
          /expected at least 1 projected skill/i
        )
        expect(rollbackSpy).toHaveBeenCalledTimes(1)
        expect(commitSpy).not.toHaveBeenCalled()
        expect(pluginInstallationService.listAll()).toEqual([])
        const pkgDir = application.getPath('feature.plugins.packages')
        expect(fs.existsSync(pkgDir) ? fs.readdirSync(pkgDir) : []).toEqual([])
      } finally {
        prepareSpy.mockRestore()
      }
    })
  })

  describe('importSystemSkill', () => {
    it('imports a discovered system skill via PluginManagerService without enabling agents, blocks duplicates, and uninstalls cleanly', async () => {
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'large-skill')
      await fs.promises.mkdir(codexSkill, { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Large Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# Large skill\n'
      )

      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })

      expect(installed).toMatchObject({
        name: 'Large Skill',
        source: 'plugin',
        sourcePluginSkillPath: '.',
        sourceUrl: pathToFileURL(await fs.promises.realpath(codexSkill)).href,
        namespace: 'codex',
        version: '1.0.0',
        isEnabled: false
      })
      expect(installed.sourcePluginId).toBeTruthy()
      expect(fs.existsSync(path.join(tempRoot, 'skills')) ? fs.readdirSync(path.join(tempRoot, 'skills')) : []).toEqual(
        []
      )
      expect(fs.realpathSync(skillService.getInstalledSkillDirectory(installed))).toBe(
        fs.realpathSync(application.getPath('feature.plugins.packages', installed.sourcePluginId!))
      )
      expect(pluginInstallationService.getById(installed.sourcePluginId!)).toMatchObject({ source: 'local' })
      expect(await dbh.db.select().from(agentSkillTable)).toEqual([])
      const mirrorPath = application.getPath('feature.agents.claude.skills', installed.folderName)
      await expect(fs.promises.access(mirrorPath)).resolves.toBeUndefined()

      // discoverSystem recognizes plugin-owned imported system skill as registered
      const discovered = await skillService.discoverSystem()
      expect(discovered).toEqual([expect.objectContaining({ status: 'registered', registeredSkillId: installed.id })])

      await expect(importSystemSkill(manager, { directoryPath: codexSkill })).rejects.toThrow(
        /System skill is already imported/
      )

      await manager.uninstall(installed.sourcePluginId!)
      await expect(fs.promises.access(path.join(codexSkill, 'SKILL.md'))).resolves.toBeUndefined()
      await expect(fs.promises.access(skillService.getInstalledSkillDirectory(installed))).rejects.toThrow()
      await expect(fs.promises.access(mirrorPath)).rejects.toThrow()
    })

    it('applies plugin-backed system updates without deadlock and enforces revision and overwrite', async () => {
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'update-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Update Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')

      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })
      expect(installed.sourcePluginId).toMatch(/^skill-system-/)

      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')
      const check = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check).toMatchObject({ state: 'available', localChanges: false })
      if (check.state !== 'available') throw new Error('Expected an available system update')

      await expect(
        applyLegacySkillRemoteUpdate({ skillId: installed.id, revision: 'stale', overwriteLocalChanges: true })
      ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_STALE })

      const installedDir = skillService.getInstalledSkillDirectory(installed)
      await fs.promises.mkdir(path.join(installedDir, 'vendor', 'helper', '.git'), { recursive: true })
      await fs.promises.writeFile(path.join(installedDir, 'vendor', 'helper', '.git', 'HEAD'), 'ref: refs/heads/main\n')
      const nestedCheck = await checkLegacySkillRemoteUpdate(installed.id)
      expect(nestedCheck).toMatchObject({ state: 'available', localChanges: true })
      if (nestedCheck.state !== 'available') throw new Error('Expected available with nested git changes')
      await expect(
        applyLegacySkillRemoteUpdate({
          skillId: installed.id,
          revision: nestedCheck.revision,
          overwriteLocalChanges: false
        })
      ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_LOCAL_CHANGES })

      await fs.promises.rm(path.join(installedDir, 'vendor'), { recursive: true, force: true })
      const cleanCheck = await checkLegacySkillRemoteUpdate(installed.id)
      expect(cleanCheck).toMatchObject({ state: 'available', localChanges: false })
      if (cleanCheck.state !== 'available') throw new Error('Expected an available update after cleanup')
      const updated = await applyLegacySkillRemoteUpdate({
        skillId: installed.id,
        revision: cleanCheck.revision,
        overwriteLocalChanges: false
      })
      expect(updated.id).toBe(installed.id)
      const updatedDir = skillService.getInstalledSkillDirectory(updated)
      await expect(fs.promises.readFile(path.join(updatedDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe('echo v2\n')
    })

    it('re-imports a plugin-backed system skill in place, preserving id, enablement, and applying an author-only change', async () => {
      await seedAgent()
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'reimport-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Reimport Skill\ndescription: CLI skill\nauthor: Alice\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')

      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })
      expect(installed.sourcePluginId).toMatch(/^skill-system-/)
      agentGlobalSkillService.upsertJoin(AGENT_ID, installed.id, true)

      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Reimport Skill\ndescription: CLI skill\nauthor: Bob\nversion: 1.1.0\n---\n# v2\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')

      const resynced = await importSystemSkill(manager, {
        directoryPath: codexSkill,
        allowResync: true,
        expectedSkillId: installed.id
      })

      expect(resynced.id).toBe(installed.id)
      expect(resynced.sourcePluginId).toBe(installed.sourcePluginId)
      expect(resynced).toMatchObject({ author: 'Bob', version: '1.1.0' })
      expect(agentGlobalSkillService.listJoinByAgent(AGENT_ID)).toEqual([{ skillId: installed.id, isEnabled: true }])
      const resyncedDir = skillService.getInstalledSkillDirectory(resynced)
      await expect(fs.promises.readFile(path.join(resyncedDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
        'echo v2\n'
      )
      expect(resynced.contentHash).toBe(await new SkillInstaller().computeContentHash(resyncedDir))
      expect(resynced.contentHash).not.toBe(installed.contentHash)
    })

    it('rejects a stale overlapping Apply instead of regressing a newer committed baseline', async () => {
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'concurrent-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Concurrent Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')
      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })

      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')
      const check2 = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check2).toMatchObject({ state: 'available', localChanges: false })
      if (check2.state !== 'available') throw new Error('Expected an available v2 update')

      // Hold the older Apply at the plugin publish step (snapshot already taken) while a
      // newer checked revision for the same skill validates and commits first.
      const originalInstall = manager.installStagedDirectoryDirect.bind(manager)
      let releaseFirst!: () => void
      let signalEntered!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      const entered = new Promise<void>((resolve) => {
        signalEntered = resolve
      })
      vi.spyOn(manager, 'installStagedDirectoryDirect').mockImplementationOnce(async (options) => {
        signalEntered()
        await gate
        return originalInstall(options)
      })
      const staleApply = applyLegacySkillRemoteUpdate({
        skillId: installed.id,
        revision: check2.revision,
        overwriteLocalChanges: false
      })
      void staleApply.catch(() => undefined)
      await entered

      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v3\n')
      const check3 = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check3).toMatchObject({ state: 'available', localChanges: false })
      if (check3.state !== 'available') throw new Error('Expected an available v3 update')
      const updated = await applyLegacySkillRemoteUpdate({
        skillId: installed.id,
        revision: check3.revision,
        overwriteLocalChanges: false
      })
      expect(updated.id).toBe(installed.id)

      releaseFirst()
      await expect(staleApply).rejects.toMatchObject({
        code: skillErrorCodes.REMOTE_STALE,
        message: expect.stringMatching(/baseline changed/)
      })

      const finalDir = skillService.getInstalledSkillDirectory(updated)
      await expect(fs.promises.readFile(path.join(finalDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe('echo v3\n')
      const finalRow = agentGlobalSkillService.getById(installed.id)
      expect(finalRow?.contentHash).toBe(await new SkillInstaller().computeContentHash(finalDir))
    })

    it('rejects an external edit saved after the final validation instead of silently discarding it', async () => {
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'external-edit-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: External Edit Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')
      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })
      const installedDir = skillService.getInstalledSkillDirectory(installed)

      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')
      const check = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check).toMatchObject({ state: 'available', localChanges: false })
      if (check.state !== 'available') throw new Error('Expected an available system update')

      // Hold Apply at the plugin publish step (both skill-lock validations already passed)
      // and save an external edit to the installed helper meanwhile.
      const originalInstall = manager.installStagedDirectoryDirect.bind(manager)
      let releasePublish!: () => void
      let signalEntered!: () => void
      const gate = new Promise<void>((resolve) => {
        releasePublish = resolve
      })
      const entered = new Promise<void>((resolve) => {
        signalEntered = resolve
      })
      const installSpy = vi.spyOn(manager, 'installStagedDirectoryDirect').mockImplementationOnce(async (options) => {
        signalEntered()
        await gate
        return originalInstall(options)
      })
      const apply = applyLegacySkillRemoteUpdate({
        skillId: installed.id,
        revision: check.revision,
        overwriteLocalChanges: false
      })
      void apply.catch(() => undefined)
      try {
        await entered
        await fs.promises.writeFile(path.join(installedDir, 'scripts', 'run.sh'), 'echo editor\n')
        releasePublish()
        await expect(apply).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_STALE })

        // The intervening edit and the recorded baseline both survive the aborted Apply.
        await expect(fs.promises.readFile(path.join(installedDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
          'echo editor\n'
        )
        expect(agentGlobalSkillService.getById(installed.id)?.contentHash).toBe(installed.contentHash)
      } finally {
        installSpy.mockRestore()
      }
    })

    it('rejects an edit saved between the final guard and the package swap, restoring it from the backup', async () => {
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'during-swap-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: During Swap Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')
      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })
      const installedDir = skillService.getInstalledSkillDirectory(installed)

      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')
      const check = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check).toMatchObject({ state: 'available', localChanges: false })
      if (check.state !== 'available') throw new Error('Expected an available system update')

      // Save an external edit immediately after the before-swap guard has read the
      // installed tree, simulating a save that lands while the guard hashes later
      // files. The swap must abort and restore the quarantined tree with the edit.
      const originalInstall = manager.installStagedDirectoryDirect.bind(manager)
      const installSpy = vi.spyOn(manager, 'installStagedDirectoryDirect').mockImplementationOnce(async (options) => {
        const originalGuard = options.beforeSwapGuard
        return originalInstall({
          ...options,
          beforeSwapGuard: async () => {
            await originalGuard?.()
            await fs.promises.writeFile(path.join(installedDir, 'scripts', 'run.sh'), 'echo during-swap\n')
          }
        })
      })
      try {
        await expect(
          applyLegacySkillRemoteUpdate({
            skillId: installed.id,
            revision: check.revision,
            overwriteLocalChanges: false
          })
        ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_STALE })

        await expect(fs.promises.readFile(path.join(installedDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
          'echo during-swap\n'
        )
        expect(agentGlobalSkillService.getById(installed.id)?.contentHash).toBe(installed.contentHash)
      } finally {
        installSpy.mockRestore()
      }
    })

    it('does not adopt a post-publication edit as the new baseline', async () => {
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'post-publish-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Post Publish Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')
      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })
      const installedDir = skillService.getInstalledSkillDirectory(installed)

      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')
      const expectedBaseline = await new SkillInstaller().computeContentHash(codexSkill)
      const check = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check).toMatchObject({ state: 'available', localChanges: false })
      if (check.state !== 'available') throw new Error('Expected an available system update')

      // Save an external edit after the plugin commit has published the new tree
      // (projection already persisted its digest) but before Apply returns.
      const originalInstall = manager.installStagedDirectoryDirect.bind(manager)
      const installSpy = vi.spyOn(manager, 'installStagedDirectoryDirect').mockImplementationOnce(async (options) => {
        const result = await originalInstall(options)
        await fs.promises.writeFile(path.join(installedDir, 'scripts', 'run.sh'), 'echo after-publish\n')
        return result
      })
      try {
        const updated = await applyLegacySkillRemoteUpdate({
          skillId: installed.id,
          revision: check.revision,
          overwriteLocalChanges: false
        })
        expect(updated.id).toBe(installed.id)
        await expect(fs.promises.readFile(path.join(installedDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
          'echo after-publish\n'
        )
        // The baseline stays the checked snapshot digest, so the edit is visible as
        // a local change instead of being adopted invisibly.
        expect(agentGlobalSkillService.getById(installed.id)?.contentHash).toBe(expectedBaseline)
        const recheck = await checkLegacySkillRemoteUpdate(installed.id)
        expect(recheck).toMatchObject({ state: 'up_to_date', localChanges: true })
      } finally {
        installSpy.mockRestore()
      }
    })

    it('preserves a second external save made into the published replacement when rollback restores the backup', async () => {
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'rollback-preserve-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Rollback Preserve Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'other.sh'), 'echo other-v1\n')
      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })
      const installedDir = skillService.getInstalledSkillDirectory(installed)

      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')
      const check = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check).toMatchObject({ state: 'available', localChanges: false })
      if (check.state !== 'available') throw new Error('Expected an available system update')

      // First save lands in the quarantined backup (detected by the after-swap
      // guard); a second save lands in the already-published replacement while
      // that guard runs. Rollback must merge the second save into the restored
      // backup instead of deleting it with the rejected replacement tree.
      const originalInstall = manager.installStagedDirectoryDirect.bind(manager)
      const installSpy = vi.spyOn(manager, 'installStagedDirectoryDirect').mockImplementationOnce(async (options) => {
        const originalBeforeGuard = options.beforeSwapGuard
        const originalAfterGuard = options.afterSwapGuard
        return originalInstall({
          ...options,
          beforeSwapGuard: async () => {
            await originalBeforeGuard?.()
            await fs.promises.writeFile(path.join(installedDir, 'scripts', 'run.sh'), 'echo first-edit\n')
          },
          afterSwapGuard: async (backupDir) => {
            await fs.promises.writeFile(path.join(installedDir, 'scripts', 'other.sh'), 'echo second-edit\n')
            await originalAfterGuard?.(backupDir)
          }
        })
      })
      try {
        await expect(
          applyLegacySkillRemoteUpdate({
            skillId: installed.id,
            revision: check.revision,
            overwriteLocalChanges: false
          })
        ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_STALE })

        await expect(fs.promises.readFile(path.join(installedDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
          'echo first-edit\n'
        )
        await expect(fs.promises.readFile(path.join(installedDir, 'scripts', 'other.sh'), 'utf-8')).resolves.toBe(
          'echo second-edit\n'
        )
        expect(agentGlobalSkillService.getById(installed.id)?.contentHash).toBe(installed.contentHash)
      } finally {
        installSpy.mockRestore()
      }
    })

    it('does not let a second save overwrite a distinct first save to the same path on rollback', async () => {
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'rollback-conflict-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Rollback Conflict Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')
      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })
      const installedDir = skillService.getInstalledSkillDirectory(installed)

      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')
      const check = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check).toMatchObject({ state: 'available', localChanges: false })
      if (check.state !== 'available') throw new Error('Expected an available system update')

      // Two editors save different versions of the same file: the first lands in the
      // incumbent tree just before the swap (detected by the after-swap guard), the
      // second lands in the published replacement while that guard runs. Rollback
      // must restore the first save untouched instead of copying the second over it,
      // and must retain the rejected tree so the second save is not deleted either.
      const originalInstall = manager.installStagedDirectoryDirect.bind(manager)
      const installSpy = vi.spyOn(manager, 'installStagedDirectoryDirect').mockImplementationOnce(async (options) => {
        const originalBeforeGuard = options.beforeSwapGuard
        const originalAfterGuard = options.afterSwapGuard
        return originalInstall({
          ...options,
          beforeSwapGuard: async () => {
            await originalBeforeGuard?.()
            await fs.promises.writeFile(path.join(installedDir, 'scripts', 'run.sh'), 'echo first-edit\n')
          },
          afterSwapGuard: async (backupDir) => {
            await fs.promises.writeFile(path.join(installedDir, 'scripts', 'run.sh'), 'echo second-edit\n')
            await originalAfterGuard?.(backupDir)
          }
        })
      })
      try {
        await expect(
          applyLegacySkillRemoteUpdate({
            skillId: installed.id,
            revision: check.revision,
            overwriteLocalChanges: false
          })
        ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_STALE })

        await expect(fs.promises.readFile(path.join(installedDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
          'echo first-edit\n'
        )
        const preservedDirs = (await fs.promises.readdir(path.dirname(installedDir))).filter((entry) =>
          entry.startsWith(`${path.basename(installedDir)}.preserved-`)
        )
        expect(preservedDirs).toHaveLength(1)
        await expect(
          fs.promises.readFile(path.join(path.dirname(installedDir), preservedDirs[0], 'scripts', 'run.sh'), 'utf-8')
        ).resolves.toBe('echo second-edit\n')
        expect(agentGlobalSkillService.getById(installed.id)?.contentHash).toBe(installed.contentHash)
      } finally {
        installSpy.mockRestore()
      }
    })

    it('retains the rejected tree instead of deleting a post-swap save that cannot merge into the backup', async () => {
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'rollback-file-to-dir-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Rollback File To Dir Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')
      await fs.promises.writeFile(path.join(codexSkill, 'helpers'), 'helper-file-v1\n')
      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })
      const installedDir = skillService.getInstalledSkillDirectory(installed)

      // The update replaces the regular file `helpers` with a directory `helpers/`.
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')
      await fs.promises.rm(path.join(codexSkill, 'helpers'))
      await fs.promises.mkdir(path.join(codexSkill, 'helpers'))
      await fs.promises.writeFile(path.join(codexSkill, 'helpers', 'run.sh'), 'echo run-v2\n')
      const check = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check).toMatchObject({ state: 'available', localChanges: false })
      if (check.state !== 'available') throw new Error('Expected an available system update')

      // A first save triggers rejection via the backup guard; a second save lands in
      // the replacement's new `helpers/run.sh`. The backup cannot represent that path
      // (its `helpers` is a regular file), so the merge fails — rollback must retain
      // the rejected tree rather than deleting the only copy of the second save.
      const originalInstall = manager.installStagedDirectoryDirect.bind(manager)
      const installSpy = vi.spyOn(manager, 'installStagedDirectoryDirect').mockImplementationOnce(async (options) => {
        const originalBeforeGuard = options.beforeSwapGuard
        const originalAfterGuard = options.afterSwapGuard
        return originalInstall({
          ...options,
          beforeSwapGuard: async () => {
            await originalBeforeGuard?.()
            await fs.promises.writeFile(path.join(installedDir, 'scripts', 'run.sh'), 'echo first-edit\n')
          },
          afterSwapGuard: async (backupDir) => {
            await fs.promises.writeFile(path.join(installedDir, 'helpers', 'run.sh'), 'echo second-save\n')
            await originalAfterGuard?.(backupDir)
          }
        })
      })
      try {
        await expect(
          applyLegacySkillRemoteUpdate({
            skillId: installed.id,
            revision: check.revision,
            overwriteLocalChanges: false
          })
        ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_STALE })

        await expect(fs.promises.readFile(path.join(installedDir, 'helpers'), 'utf-8')).resolves.toBe(
          'helper-file-v1\n'
        )
        await expect(fs.promises.readFile(path.join(installedDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
          'echo first-edit\n'
        )
        const preservedDirs = (await fs.promises.readdir(path.dirname(installedDir))).filter((entry) =>
          entry.startsWith(`${path.basename(installedDir)}.preserved-`)
        )
        expect(preservedDirs).toHaveLength(1)
        await expect(
          fs.promises.readFile(path.join(path.dirname(installedDir), preservedDirs[0], 'helpers', 'run.sh'), 'utf-8')
        ).resolves.toBe('echo second-save\n')
        expect(agentGlobalSkillService.getById(installed.id)?.contentHash).toBe(installed.contentHash)
      } finally {
        installSpy.mockRestore()
      }
    })

    it('does not conflate nested SKILL.md and skill.md files during rollback preservation', async () => {
      // The scenario needs a case-sensitive filesystem to hold both nested names;
      // on a case-insensitive filesystem the two files cannot coexist at all.
      const probeDir = await createTempDir('case-probe-')
      await fs.promises.mkdir(path.join(probeDir, 'docs'))
      await fs.promises.writeFile(path.join(probeDir, 'docs', 'SKILL.md'), 'upper\n')
      await fs.promises.writeFile(path.join(probeDir, 'docs', 'skill.md'), 'lower\n')
      if ((await fs.promises.readdir(path.join(probeDir, 'docs'))).length !== 2) return

      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'rollback-nested-descriptor-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.mkdir(path.join(codexSkill, 'docs'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Rollback Nested Descriptor Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')
      await fs.promises.writeFile(path.join(codexSkill, 'docs', 'SKILL.md'), 'upper-v1\n')
      await fs.promises.writeFile(path.join(codexSkill, 'docs', 'skill.md'), 'lower-v1\n')
      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })
      const installedDir = skillService.getInstalledSkillDirectory(installed)

      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')
      const check = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check).toMatchObject({ state: 'available', localChanges: false })
      if (check.state !== 'available') throw new Error('Expected an available system update')

      // A first save to scripts/run.sh triggers rejection; a second save edits only
      // the lowercase nested descriptor in the published replacement. Rollback must
      // restore that edit to docs/skill.md and leave docs/SKILL.md untouched, instead
      // of conflating the two nested names into one map entry.
      const originalInstall = manager.installStagedDirectoryDirect.bind(manager)
      const installSpy = vi.spyOn(manager, 'installStagedDirectoryDirect').mockImplementationOnce(async (options) => {
        const originalBeforeGuard = options.beforeSwapGuard
        const originalAfterGuard = options.afterSwapGuard
        return originalInstall({
          ...options,
          beforeSwapGuard: async () => {
            await originalBeforeGuard?.()
            await fs.promises.writeFile(path.join(installedDir, 'scripts', 'run.sh'), 'echo first-edit\n')
          },
          afterSwapGuard: async (backupDir) => {
            await fs.promises.writeFile(path.join(installedDir, 'docs', 'skill.md'), 'lower-second-edit\n')
            await originalAfterGuard?.(backupDir)
          }
        })
      })
      try {
        await expect(
          applyLegacySkillRemoteUpdate({
            skillId: installed.id,
            revision: check.revision,
            overwriteLocalChanges: false
          })
        ).rejects.toMatchObject({ code: skillErrorCodes.REMOTE_STALE })

        await expect(fs.promises.readFile(path.join(installedDir, 'docs', 'SKILL.md'), 'utf-8')).resolves.toBe(
          'upper-v1\n'
        )
        await expect(fs.promises.readFile(path.join(installedDir, 'docs', 'skill.md'), 'utf-8')).resolves.toBe(
          'lower-second-edit\n'
        )
        await expect(fs.promises.readFile(path.join(installedDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
          'echo first-edit\n'
        )
        expect(agentGlobalSkillService.getById(installed.id)?.contentHash).toBe(installed.contentHash)
      } finally {
        installSpy.mockRestore()
      }
    })

    it('does not adopt a pre-projection edit as the baseline even when a corrective baseline write would fail', async () => {
      const codexSkill = path.join(tempRoot, 'home', '.codex', 'skills', 'projection-race-skill')
      await fs.promises.mkdir(path.join(codexSkill, 'scripts'), { recursive: true })
      await fs.promises.writeFile(
        path.join(codexSkill, 'SKILL.md'),
        '---\nname: Projection Race Skill\ndescription: CLI skill\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v1\n')
      const installed = await importSystemSkill(manager, { directoryPath: codexSkill })
      const installedDir = skillService.getInstalledSkillDirectory(installed)

      await fs.promises.writeFile(path.join(codexSkill, 'scripts', 'run.sh'), 'echo v2\n')
      const expectedBaseline = await new SkillInstaller().computeContentHash(codexSkill)
      const check = await checkLegacySkillRemoteUpdate(installed.id)
      expect(check).toMatchObject({ state: 'available', localChanges: false })
      if (check.state !== 'available') throw new Error('Expected an available system update')

      // Save an edit into the published replacement after the swap (after-swap
      // guard point) but before projection hashes the installed tree, and make
      // any corrective `update` write fail. The checked digest must already be
      // the persisted baseline — no corrective write may be needed — so the edit
      // stays visible as a local change instead of becoming the baseline.
      const originalInstall = manager.installStagedDirectoryDirect.bind(manager)
      const installSpy = vi.spyOn(manager, 'installStagedDirectoryDirect').mockImplementationOnce(async (options) => {
        const originalAfterGuard = options.afterSwapGuard
        return originalInstall({
          ...options,
          afterSwapGuard: async (backupDir) => {
            await fs.promises.writeFile(path.join(installedDir, 'scripts', 'run.sh'), 'echo projection-race\n')
            await originalAfterGuard?.(backupDir)
          }
        })
      })
      const updateSpy = vi.spyOn(agentGlobalSkillService, 'update').mockImplementation(() => {
        throw new Error('simulated corrective baseline write failure')
      })
      try {
        const updated = await applyLegacySkillRemoteUpdate({
          skillId: installed.id,
          revision: check.revision,
          overwriteLocalChanges: false
        })
        expect(updated.id).toBe(installed.id)
        await expect(fs.promises.readFile(path.join(installedDir, 'scripts', 'run.sh'), 'utf-8')).resolves.toBe(
          'echo projection-race\n'
        )
        expect(agentGlobalSkillService.getById(installed.id)?.contentHash).toBe(expectedBaseline)
        const recheck = await checkLegacySkillRemoteUpdate(installed.id)
        expect(recheck).toMatchObject({ state: 'up_to_date', localChanges: true })
      } finally {
        updateSpy.mockRestore()
        installSpy.mockRestore()
      }
    })
  })

  describe('CherryIN marketplace and subscription distribution', () => {
    const itemId = 'sample skill/collection'

    function servePackage(files: Record<string, string>, collection = true) {
      const zip = new JSZip()
      for (const [name, content] of Object.entries(files)) zip.file(name, Buffer.from(content))
      const item = {
        id: itemId,
        name: { en: 'one', zh: null },
        description: { en: '', zh: null },
        longDescription: { en: '', zh: null },
        domain: 'Other',
        author: 'Cherry',
        version: '1.0',
        tags: collection ? ['collection'] : [],
        githubRepoUrl: null,
        sourceUrl: null,
        icon: null,
        packageSize: null,
        packageName: 'skills.zip',
        downloadUrl: `https://skills.cherryin.ai/api/skills/${encodeURIComponent(itemId)}/download`,
        hasPackage: true,
        downloads: 1,
        releaseDate: '2026-09-22'
      }
      vi.mocked(net.fetch).mockImplementation(async () => Response.json(item))
      vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
        expect(url).toBe(item.downloadUrl)
        await fs.promises.writeFile(destination, await zip.generateAsync({ type: 'nodebuffer' }), { flag: 'wx' })
      })
      return item
    }

    it('reads public REST pagination, caches members on detail open without installing, and surfaces HTTP errors', async () => {
      const item = { ...servePackage({}), longDescription: undefined }
      vi.mocked(net.fetch).mockResolvedValueOnce(
        Response.json({
          items: [item],
          pagination: { offset: 100, limit: 100, total: 101, hasMore: false }
        })
      )
      const page = await listMarketplaceSkills({ offset: 100, limit: 100 })
      expect(page.pagination).toEqual({ offset: 100, limit: 100, total: 101, hasMore: false })
      expect(page.items[0]).not.toHaveProperty('longDescription')

      servePackage({ 'one/SKILL.md': '---\nname: one\n---\n# One', 'two/SKILL.md': '---\nname: two\n---\n# Two' })
      const detail = await manager.getMarketplaceSkillDetail(itemId)
      expect(detail.membersKnown).toBe(true)
      expect(detail.members).toEqual([
        { path: 'one', name: 'one' },
        { path: 'two', name: 'two' }
      ])
      expect(dbh.db.select().from(agentGlobalSkillTable).all()).toEqual([])
      expect((await manager.getMarketplaceSkillDetail(itemId)).members).toEqual(detail.members)

      vi.mocked(net.fetch).mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 429 }))
      await expect(getMarketplaceSkill(itemId)).rejects.toThrow('CherryIN HTTP 429')
    })

    it('discards the previous revision when a collection changes between preview and install', async () => {
      servePackage({ 'old/SKILL.md': '---\nname: old\n---\n# Old' })
      await manager.getMarketplaceSkillDetail(itemId)
      const updated = servePackage({ 'new/SKILL.md': '---\nname: new\n---\n# New' })
      updated.version = '2.0'
      const result = await manager.installMarketplaceSkill(itemId, ['new'])
      expect(result.installed.map((s) => s.name)).toEqual(['new'])
      expect(remoteFetch.fetchRemoteFile).toHaveBeenCalledTimes(2)
    })

    it('reuses the preview for a selection and preserves earlier members on the next install', async () => {
      servePackage({
        'one/SKILL.md': '---\nname: one\ndescription: First tool\n---\n# One',
        'two/SKILL.md': '---\nname: two\n---\n# Two'
      })
      const detail = await manager.getMarketplaceSkillDetail(itemId)
      expect(detail.members[0]).toMatchObject({ path: 'one', description: 'First tool' })
      const pending = manager.installMarketplaceSkill(itemId, ['two'])
      await expect(manager.installMarketplaceSkill(itemId, ['one'])).rejects.toThrow(/selection/)
      const first = await pending
      expect(first.installed.map((s) => s.name)).toEqual(['two'])
      expect(first.members).toHaveLength(2)
      expect(remoteFetch.fetchRemoteFile).toHaveBeenCalledOnce()
      await expect(manager.installMarketplaceSkill(itemId, ['unknown'])).rejects.toThrow(/selection/)
      const folder = skillService.getInstalledSkillDirectory(first.installed[0])
      await fs.promises.writeFile(path.join(folder, 'notes.txt'), 'keep')
      const second = await manager.installMarketplaceSkill(itemId, ['one'])
      expect(
        await fs.promises.readFile(
          path.join(skillService.getInstalledSkillDirectory(second.alreadyInstalled[0]), 'notes.txt'),
          'utf8'
        )
      ).toBe('keep')
      expect(second.installed.map((s) => s.name)).toEqual(['one'])
      expect(second.alreadyInstalled.map((s) => s.id)).toEqual([first.installed[0].id])
    })

    it('installs a root descriptor via PluginManagerService without enabling agents', async () => {
      await seedAgent()
      servePackage({ 'SKILL.md': '---\nname: one\ndescription: First skill\n---\n# One' }, false)

      const result = await installMarketplaceSkill(manager, itemId)

      expect(result.failed).toEqual([])
      expect(result.members).toEqual([{ path: '', name: 'one' }])
      expect(result.installed).toMatchObject([
        { name: 'one', source: 'plugin', namespace: marketplaceSkillNamespace(itemId), isEnabled: false }
      ])
      expect(result.installed[0]?.sourcePluginId).toBeTruthy()
      expect(pluginInstallationService.getById(result.installed[0].sourcePluginId!)).not.toBeNull()
      expect(dbh.db.select().from(agentSkillTable).all()).toHaveLength(0)
    })

    it('rejects an oversized marketplace member and cleans up temp/DB state', async () => {
      servePackage({ 'one/SKILL.md': '---\nname: one\n---\n# One' })
      const actual = await vi.importActual<typeof skillInstallArchive>('../skillInstallArchive')
      vi.mocked(skillInstallArchive.extractZip).mockImplementationOnce(async (zipPath, destination) => {
        await actual.extractZip(zipPath, destination)
        const file = await fs.promises.open(path.join(destination, 'one', 'large.bin'), 'w')
        try {
          await file.truncate(skillInstallArchive.MAX_SKILL_SIZE + 1)
        } finally {
          await file.close()
        }
      })

      await expect(installMarketplaceSkill(manager, itemId)).rejects.toThrow(
        `over the ${skillInstallArchive.MAX_SKILL_SIZE}-byte limit`
      )
      expect(dbh.db.select().from(agentGlobalSkillTable).all()).toEqual([])
      expect(pluginInstallationService.listAll()).toEqual([])
      expect(await fs.promises.readdir(path.join(tempRoot, 'skill-temp'))).toEqual([])
    })

    it('restores package dir before relinking Claude and external export mirrors when layout-move upgrade rolls back', async () => {
      const origGet = vi.mocked(application.get).getMockImplementation()!
      vi.spyOn(application, 'get').mockImplementation(((name: string) => {
        if (name === 'PreferenceService') {
          return {
            get: (key: string) => {
              if (key === 'agent.skills.external_export.enabled') return true

              return undefined
            },
            set: vi.fn()
          }
        }
        return (origGet as (serviceName: string) => unknown)(name)
      }) as never)
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)

      const v1Dir = path.join(tempRoot, 'relocate-rollback-v1')
      await fs.promises.mkdir(v1Dir, { recursive: true })
      await fs.promises.writeFile(
        path.join(v1Dir, 'SKILL.md'),
        '---\nname: Relocate Skill\ndescription: v1 root\nversion: 1.0.0\n---\n# v1\n'
      )

      const v1 = await manager.installPackageDirect(
        { kind: 'local_dir', target: v1Dir },
        { pluginIdOverride: 'relocate-tools' }
      )
      expect(v1.skills).toHaveLength(1)
      const folder = agentGlobalSkillService.getById(v1.skills[0].installedSkillId!)!.folderName
      const pkgDir = application.getPath('feature.plugins.packages', 'relocate-tools')
      const claudeMirror = path.join(tempRoot, 'claude-skills', folder, 'SKILL.md')
      const externalMirror = path.join(tempRoot, 'external-skills', folder, 'SKILL.md')
      expect(fs.readFileSync(claudeMirror, 'utf8')).toContain('# v1')
      expect(fs.readFileSync(externalMirror, 'utf8')).toContain('# v1')

      const v2Dir = path.join(tempRoot, 'relocate-rollback-v2')
      await fs.promises.mkdir(path.join(v2Dir, 'one'), { recursive: true })
      await fs.promises.mkdir(path.join(v2Dir, 'two'), { recursive: true })
      await fs.promises.writeFile(
        path.join(v2Dir, 'one', 'SKILL.md'),
        '---\nname: One\ndescription: v2 one\nversion: 2.0.0\n---\n# v2 one\n'
      )
      await fs.promises.writeFile(
        path.join(v2Dir, 'two', 'SKILL.md'),
        '---\nname: Two\ndescription: v2 two\nversion: 2.0.0\n---\n# v2 two\n'
      )

      vi.spyOn(pluginInstallationService, 'upsertTx').mockImplementationOnce(() => {
        throw new Error('simulated tx failure after disk swap')
      })

      await expect(
        manager.installPackageDirect(
          { kind: 'local_dir', target: v2Dir },
          { pluginIdOverride: 'relocate-tools', allowUpgrade: true }
        )
      ).rejects.toThrow(/simulated tx failure after disk swap/)

      // backupDir must already be restored to pkgDir before relinkPluginSkillMirrors runs,
      // leaving both Claude and external export mirrors pointing to valid restored v1 files.
      expect(fs.readFileSync(claudeMirror, 'utf8')).toContain('# v1')
      expect(fs.readFileSync(externalMirror, 'utf8')).toContain('# v1')
      // On POSIX the mirrors are symlinks into the restored package dir; on Windows
      // they are verified copies by design, so only their restored v1 contents hold.
      if (process.platform !== 'win32') {
        expect(fs.realpathSync(path.dirname(claudeMirror))).toBe(fs.realpathSync(pkgDir))
        expect(fs.realpathSync(path.dirname(externalMirror))).toBe(fs.realpathSync(pkgDir))
      }
      expect(fs.existsSync(path.join(tempRoot, 'claude-skills', 'relocate-tools--one'))).toBe(false)
    })

    it('deduplicates concurrent installs, isolates conflicting members, preserves existing files, and retries cleanly', async () => {
      await seedAgent()
      servePackage({ 'one/SKILL.md': '---\nname: one\n---\n# One', 'two/SKILL.md': '---\nname: two\n---\n# Two' })
      const pluginId = deriveDeterministicPluginId('cherryin', itemId, 'one')
      const conflictFolder = resolvePluginSkillFolderName(pluginId, 'two')
      const userDir = application.getPath('feature.agents.skills', conflictFolder)
      await fs.promises.mkdir(userDir, { recursive: true })
      await fs.promises.writeFile(path.join(userDir, 'SKILL.md'), '# User file')
      dbh.db
        .insert(agentGlobalSkillTable)
        .values({ id: SKILL_ID_2, name: 'two', folderName: conflictFolder, source: 'local', contentHash: 'user' })
        .run()

      const first = manager.installMarketplaceSkill(itemId)
      expect(manager.installMarketplaceSkill(itemId)).toBe(first)
      const partial = await first

      expect(partial.installed).toHaveLength(1)
      expect(partial.installed[0]?.name).toBe('one')
      expect(partial.failed).toMatchObject([{ path: 'two', error: expect.stringContaining('refusing to overwrite') }])
      expect(await fs.promises.readFile(path.join(userDir, 'SKILL.md'), 'utf8')).toBe('# User file')

      // Enable surviving skill for agent before resolving conflict and clicking "Install remaining"
      const survivingId = partial.installed[0].id
      agentGlobalSkillService.upsertJoin(AGENT_ID, survivingId, true)

      await skillService.uninstall(SKILL_ID_2)
      const firstDir = skillService.getInstalledSkillDirectory(partial.installed[0])
      await fs.promises.writeFile(path.join(firstDir, 'user-note.txt'), 'keep')

      const retried = await manager.installMarketplaceSkill(itemId)
      expect(retried.failed).toEqual([])
      expect(retried.installed.map((s) => s.name)).toEqual(['two'])
      expect(retried.alreadyInstalled.map((s) => s.id)).toEqual([survivingId])

      const allProjected = agentGlobalSkillService.listBySourcePluginId(pluginId)
      expect(allProjected).toHaveLength(2)
      const oneRow = allProjected.find((s) => s.name === 'one')!
      expect(oneRow.id).toBe(survivingId)
      expect(oneRow.folderName).toBe(resolvePluginSkillFolderName(pluginId, 'one'))
      expect(oneRow.sourcePluginSkillPath).toBe('one')
      expect(agentGlobalSkillService.listJoinByAgent(AGENT_ID)).toEqual([{ skillId: survivingId, isEnabled: true }])
      await expect(
        fs.promises.lstat(application.getPath('feature.agents.claude.skills', pluginId))
      ).rejects.toMatchObject({
        code: 'ENOENT'
      })
      await expect(
        fs.promises.access(application.getPath('feature.agents.claude.skills', oneRow.folderName))
      ).resolves.toBeUndefined()
      expect(
        await fs.promises.readFile(path.join(skillService.getInstalledSkillDirectory(oneRow), 'user-note.txt'), 'utf8')
      ).toBe('keep')
    })

    it('installs equal-length CJK collection members, blocks individual uninstall, exports archives, and uninstalls via plugin', async () => {
      servePackage({
        'repo/剪口播/SKILL.md': '---\nname: 剪口播\n---\n# 剪口播',
        'repo/自进化/SKILL.md': '---\nname: 自进化\n---\n# 自进化',
        'repo/口播成片/SKILL.md': '---\nname: 口播成片\n---\n# 口播成片',
        'repo/ian-xiaohei-svg-motion/SKILL.md': '---\nname: ian-xiaohei-svg-motion\n---\n# Motion'
      })

      const result = await installMarketplaceSkill(manager, itemId)
      expect(result.failed).toEqual([])
      expect(result.installed).toHaveLength(4)
      expect(result.installed.map((s) => s.name).sort()).toEqual([
        'ian-xiaohei-svg-motion',
        '剪口播',
        '口播成片',
        '自进化'
      ])
      const pluginId = result.installed[0].sourcePluginId!
      expect(new Set(result.installed.map((s) => s.folderName)).size).toBe(4)

      const chineseSkill = result.installed.find((s) => s.name === '剪口播')!
      const exported = await skillService.exportArchive(chineseSkill.id)
      expect(exported.byteLength).toBeGreaterThan(0)
      await expect(skillService.uninstall(chineseSkill.id)).rejects.toThrow(
        new RegExp(`managed by plugin "${pluginId}"`)
      )

      await manager.uninstall(pluginId)
      expect(agentGlobalSkillService.listBySourcePluginId(pluginId)).toEqual([])
      expect(pluginInstallationService.getById(pluginId)).toBeNull()
    })

    it.each<Record<string, string>>([
      { 'one/SKILL.md': '# One', 'ONE/extra.md': '# Conflict', 'two/SKILL.md': '# Two' },
      { 'README.md': '# No skills' }
    ])('rejects ambiguous or empty marketplace packages before changing the database', async (files) => {
      servePackage(files)
      await expect(installMarketplaceSkill(manager, itemId)).rejects.toThrow(/Conflicting|contains no skills/)
      expect(dbh.db.select().from(agentGlobalSkillTable).all()).toEqual([])
      expect(pluginInstallationService.listAll()).toEqual([])
    })

    it('installs GitHub and ZIP subscription skills through PluginManagerService idempotently', async () => {
      const githubSkillDir = await createTempDir('sub-gh-')
      await fs.promises.writeFile(
        path.join(githubSkillDir, 'SKILL.md'),
        '---\nname: sub-gh\ndescription: GitHub subscription\n---\n# Sub GH\n'
      )
      vi.mocked(skillRemoteSource.fetchRemoteSkill).mockResolvedValueOnce({
        tempDir: githubSkillDir,
        skillDir: githubSkillDir,
        sourceUrl: 'https://raw.githubusercontent.com/owner/repo/refs/heads/main/SKILL.md'
      })

      const ghDetail: MarketplaceSkillDetail = {
        id: 'gh-sub',
        name: { en: 'Sub GH', zh: null },
        description: { en: '', zh: null },
        longDescription: { en: '', zh: null },
        domain: 'Other',
        author: '',
        version: '',
        tags: [],
        githubRepoUrl: null,
        sourceUrl: null,
        icon: null,
        packageSize: null,
        packageName: null,
        downloadUrl: null,
        hasPackage: false,
        downloads: 0,
        releaseDate: '',
        members: [],
        membersKnown: false,
        isCollection: false,
        subscription: {
          sourceId: 'feed-1',
          kind: 'github',
          url: 'https://github.com/owner/repo/blob/main/SKILL.md'
        }
      }

      const ghResult = await installSubscriptionSkill(manager, ghDetail)
      expect(ghResult.failed).toEqual([])
      expect(ghResult.installed).toHaveLength(1)
      expect(ghResult.installed[0]).toMatchObject({ source: 'plugin', name: 'sub-gh' })
      expect(pluginInstallationService.getById(ghResult.installed[0].sourcePluginId!)).not.toBeNull()

      const zip = new JSZip()
      zip.file('a/SKILL.md', '---\nname: zip-sub-a\n---\n# A')
      zip.file('b/SKILL.md', '---\nname: zip-sub-b\n---\n# B')
      const zipUrl = 'https://example.com/feed/bundle.zip'
      vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
        expect(url).toBe(zipUrl)
        await fs.promises.writeFile(destination, await zip.generateAsync({ type: 'nodebuffer' }), { flag: 'wx' })
      })

      const zipDetail: MarketplaceSkillDetail = {
        ...ghDetail,
        id: 'zip-sub',
        name: { en: 'Zip Bundle', zh: null },
        subscription: {
          sourceId: 'feed-1',
          kind: 'zip',
          url: zipUrl
        }
      }

      const firstZip = await installSubscriptionSkill(manager, zipDetail)
      expect(firstZip.failed).toEqual([])
      expect(firstZip.installed).toHaveLength(2)
      const pluginId = firstZip.installed[0].sourcePluginId!
      expect(agentGlobalSkillService.listBySourcePluginId(pluginId)).toHaveLength(2)
      expect(fs.existsSync(path.join(tempRoot, 'skills')) ? fs.readdirSync(path.join(tempRoot, 'skills')) : []).toEqual(
        []
      )
      for (const skill of firstZip.installed) {
        expect(skill.sourcePluginSkillPath).toBeTruthy()
        expect(
          fs
            .realpathSync(skillService.getInstalledSkillDirectory(skill))
            .startsWith(fs.realpathSync(application.getPath('feature.plugins.packages', pluginId)))
        ).toBe(true)
      }

      const secondZip = await installSubscriptionSkill(manager, zipDetail)
      expect(secondZip.installed).toEqual([])
      expect(secondZip.alreadyInstalled).toHaveLength(2)

      const claudePluginDetail: MarketplaceSkillDetail = {
        ...ghDetail,
        id: 'claude-plugin-entry',
        name: { en: 'code-review', zh: null },
        isCollection: true,
        membersKnown: true,
        members: [{ path: '', name: 'code-review' }],
        subscription: {
          sourceId: 'claude-mkt',
          kind: 'github',
          url: 'https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-review'
        }
      }
      const installDirectSpy = vi.spyOn(manager, 'installPackageDirect').mockResolvedValueOnce({
        id: 'code-review-plugin',
        version: '1.0.0',
        builtin: false,
        installState: 'installed-enabled',
        runtimeState: 'active',
        generation: 1,
        source: 'remote',
        display: { displayName: 'code-review' },
        skills: [{ id: 'review', name: 'review', relativeDir: 'skills/review' }],
        mcpServers: [],
        diagnostics: []
      })
      const projectedSkill = {
        id: 'projected-review-1',
        name: 'review',
        source: 'plugin' as const,
        sourcePluginId: 'code-review-plugin',
        sourcePluginSkillPath: 'skills/review',
        sourceUrl: claudePluginDetail.subscription!.url
      } as Awaited<ReturnType<typeof skillService.list>>[number]
      vi.spyOn(skillService, 'list').mockResolvedValueOnce([projectedSkill])

      const claudeResult = await installSubscriptionSkill(manager, claudePluginDetail)
      expect(installDirectSpy).toHaveBeenCalledWith(
        {
          kind: 'url',
          target: 'https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-review'
        },
        { allowUpgrade: false, initialMcpEnabled: false }
      )
      expect(claudeResult.failed).toEqual([])
      expect(claudeResult.installed).toEqual([projectedSkill])
      expect(claudeResult.members).toEqual([{ path: 'skills/review', name: 'review' }])
    })
  })
})
