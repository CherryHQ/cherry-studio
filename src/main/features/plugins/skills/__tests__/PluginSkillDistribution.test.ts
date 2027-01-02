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
  let externalExportEnabled: boolean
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
    externalExportEnabled = false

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
            if (key === 'agent.skills.external_export.enabled') return externalExportEnabled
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

    it('upgrades an existing mixed-case skills.sh install in place when reinstalled via its lowercase slug and preserves disabled state', async () => {
      const legacyUrl = 'https://skills.sh/oubigfa/de-ai-prompt-enhancer-writer-booster-skill/de-AI-writing'
      const canonicalUrl = 'https://skills.sh/oubigfa/de-ai-prompt-enhancer-writer-booster-skill/de-ai-writing'
      const stageFixture = async (version: string, sourceUrl: string, aliasSourceUrls?: string[]) => {
        const fetchedRoot = await createTempDir('remote-skills-sh-')
        const skillDir = path.join(fetchedRoot, 'de-AI-writing')
        await fs.promises.mkdir(skillDir, { recursive: true })
        await fs.promises.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---\nname: de-AI-writing\ndescription: De-AI writing helper\nversion: ${version}\n---\n# De-AI\n`
        )
        return { tempDir: fetchedRoot, skillDir, sourceUrl, ...(aliasSourceUrls ? { aliasSourceUrls } : {}) }
      }

      vi.mocked(skillRemoteSource.fetchRemoteSkill)
        .mockResolvedValueOnce(await stageFixture('1.0.0', legacyUrl, [canonicalUrl]))
        .mockResolvedValueOnce(await stageFixture('2.0.0', canonicalUrl, [legacyUrl]))
        .mockResolvedValueOnce(await stageFixture('3.0.0', canonicalUrl, [legacyUrl]))

      const first = await installRemoteSkill(manager, {
        installSource: 'skills.sh:oubigfa/de-ai-prompt-enhancer-writer-booster-skill/de-AI-writing'
      })
      const legacyPluginId = deriveDeterministicPluginId('skill', legacyUrl, 'de-AI-writing')
      expect(first.sourcePluginId).toBe(legacyPluginId)

      await manager.setEnabled(legacyPluginId, false)
      expect(pluginInstallationService.getById(legacyPluginId)?.installState).toBe('installed-disabled')
      expect(agentGlobalSkillService.getById(first.id)?.isGlobalEnabled).toBe(false)

      const second = await installRemoteSkill(manager, {
        installSource: 'skills.sh:oubigfa/de-ai-prompt-enhancer-writer-booster-skill/de-ai-writing'
      })
      expect(second.id).toBe(first.id)
      expect(second.sourcePluginId).toBe(legacyPluginId)
      expect(second.folderName).toBe(first.folderName)
      expect(second.sourceUrl).toBe(canonicalUrl)
      expect(second.version).toBe('2.0.0')
      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(pluginInstallationService.getById(legacyPluginId)).toMatchObject({
        id: legacyPluginId,
        sourceUrl: canonicalUrl,
        installState: 'installed-disabled'
      })
      expect(agentGlobalSkillService.listAll()).toHaveLength(1)
      expect(agentGlobalSkillService.getById(first.id)?.isGlobalEnabled).toBe(false)

      // Subsequent reinstalls match the migrated row while the descriptor still owns its legacy handle.
      const third = await installRemoteSkill(manager, {
        installSource: 'skills.sh:oubigfa/de-ai-prompt-enhancer-writer-booster-skill/de-ai-writing'
      })
      expect(third.id).toBe(first.id)
      expect(third.sourcePluginId).toBe(legacyPluginId)
      expect(third.version).toBe('3.0.0')
      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(agentGlobalSkillService.listAll()).toHaveLength(1)
    })

    it('fails closed when a migrated skills.sh plugin is later split into separate mixed-case and lowercase descriptors', async () => {
      const upperUrl = 'https://skills.sh/owner/repo/de-AI-writing'
      const lowerUrl = 'https://skills.sh/owner/repo/de-ai-writing'
      const stageFixture = async (
        folder: string,
        name: string,
        version: string,
        sourceUrl: string,
        aliasSourceUrls?: string[]
      ) => {
        const fetchedRoot = await createTempDir(`remote-skills-sh-${folder}-`)
        const skillDir = path.join(fetchedRoot, folder)
        await fs.promises.mkdir(skillDir, { recursive: true })
        await fs.promises.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---\nname: ${name}\ndescription: ${folder} variant\nversion: ${version}\n---\n# ${name}\n`
        )
        return { tempDir: fetchedRoot, skillDir, sourceUrl, ...(aliasSourceUrls ? { aliasSourceUrls } : {}) }
      }

      vi.mocked(skillRemoteSource.fetchRemoteSkill)
        .mockReset()
        .mockResolvedValueOnce(await stageFixture('upper', 'de-AI-writing', '1.0.0', upperUrl, [lowerUrl]))
        .mockResolvedValueOnce(await stageFixture('upper', 'de-AI-writing', '2.0.0', lowerUrl, [upperUrl]))
        .mockResolvedValueOnce(await stageFixture('upper', 'de-AI-writing', '3.0.0', upperUrl))
        .mockResolvedValueOnce(await stageFixture('lower', 'de-ai-writing', '4.0.0', lowerUrl))
        .mockResolvedValueOnce(await stageFixture('upper', 'de-AI-writing', '3.0.0', upperUrl))
        .mockResolvedValueOnce(await stageFixture('lower', 'de-ai-writing', '4.0.0', lowerUrl))

      const first = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/de-AI-writing' })
      const legacyPluginId = deriveDeterministicPluginId('skill', upperUrl, 'de-AI-writing')
      expect(first.sourcePluginId).toBe(legacyPluginId)

      const migrated = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/de-ai-writing' })
      expect(migrated.sourcePluginId).toBe(legacyPluginId)
      expect(migrated.sourceUrl).toBe(lowerUrl)
      expect(migrated.version).toBe('2.0.0')

      await expect(
        installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/de-AI-writing' })
      ).rejects.toThrow(/already installed by a different package/i)
      await expect(
        installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/de-ai-writing' })
      ).rejects.toThrow(/already installed by a different package/i)

      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(pluginInstallationService.getById(legacyPluginId)).toMatchObject({
        id: legacyPluginId,
        sourceUrl: lowerUrl,
        version: '2.0.0'
      })
      expect(agentGlobalSkillService.listAll()).toHaveLength(1)

      await manager.uninstall(legacyPluginId)
      const splitUpper = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/de-AI-writing' })
      const splitLower = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/de-ai-writing' })
      expect(splitUpper.id).not.toBe(splitLower.id)
      expect(splitUpper.sourcePluginId).not.toBe(splitLower.sourcePluginId)
      expect(splitUpper.folderName).not.toBe(splitLower.folderName)
      expect(pluginInstallationService.listAll()).toHaveLength(2)
      expect(agentGlobalSkillService.listAll()).toHaveLength(2)
    })

    it('upgrades a punctuation-changing skills.sh alias in place while still rejecting unrelated packages', async () => {
      const legacyUrl = 'https://skills.sh/owner/repo/Foo--Bar'
      const canonicalUrl = 'https://skills.sh/owner/repo/foo-bar'
      const stageFixture = async (version: string, sourceUrl: string, aliasSourceUrls?: string[]) => {
        const fetchedRoot = await createTempDir('remote-skills-sh-punct-')
        const skillDir = path.join(fetchedRoot, 'Foo--Bar')
        await fs.promises.mkdir(skillDir, { recursive: true })
        await fs.promises.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---\nname: Foo--Bar\ndescription: Punctuated skill\nversion: ${version}\n---\n# Foo--Bar\n`
        )
        return { tempDir: fetchedRoot, skillDir, sourceUrl, ...(aliasSourceUrls ? { aliasSourceUrls } : {}) }
      }

      vi.mocked(skillRemoteSource.fetchRemoteSkill)
        .mockReset()
        .mockResolvedValueOnce(await stageFixture('1.0.0', legacyUrl, [canonicalUrl]))
        .mockResolvedValueOnce(await stageFixture('2.0.0', canonicalUrl, [legacyUrl]))
        .mockResolvedValueOnce(await stageFixture('3.0.0', canonicalUrl, [legacyUrl]))

      const first = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/Foo--Bar' })
      const legacyPluginId = deriveDeterministicPluginId('skill', legacyUrl, 'Foo--Bar')
      expect(first.sourcePluginId).toBe(legacyPluginId)

      await manager.setEnabled(legacyPluginId, false)

      const second = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })
      expect(second.id).toBe(first.id)
      expect(second.sourcePluginId).toBe(legacyPluginId)
      expect(second.folderName).toBe(first.folderName)
      expect(second.sourceUrl).toBe(canonicalUrl)
      expect(second.version).toBe('2.0.0')
      expect(pluginInstallationService.getById(legacyPluginId)).toMatchObject({
        id: legacyPluginId,
        sourceUrl: canonicalUrl,
        installState: 'installed-disabled'
      })
      expect(agentGlobalSkillService.getById(first.id)?.isGlobalEnabled).toBe(false)

      const third = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })
      expect(third.id).toBe(first.id)
      expect(third.sourcePluginId).toBe(legacyPluginId)
      expect(third.version).toBe('3.0.0')
      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(agentGlobalSkillService.listAll()).toHaveLength(1)

      const unrelated = await stageFixture('9.0.0', 'https://skills.sh/other/repo/foo-bar')
      await expect(
        manager.installStagedDirectoryDirect({
          fetched: {
            sourceKind: 'remote',
            sourceUrl: unrelated.sourceUrl,
            commitSha: null,
            packageRoot: unrelated.skillDir,
            fallbackName: 'Foo--Bar'
          },
          pluginIdOverride: legacyPluginId,
          displayNameOverride: 'Foo--Bar',
          parseMode: 'skills-only',
          minProjectedSkills: 1,
          allowUpgrade: true
        })
      ).rejects.toThrow(/already installed by a different package/i)
      expect(pluginInstallationService.getById(legacyPluginId)).toMatchObject({
        sourceUrl: canonicalUrl,
        version: '3.0.0'
      })
    })

    it('retains distinct plugin and skill identities when separate descriptors own mixed-case and lowercase names', async () => {
      const upperUrl = 'https://skills.sh/owner/repo/de-AI-writing'
      const lowerUrl = 'https://skills.sh/owner/repo/de-ai-writing'
      const stageFixture = async (folder: string, name: string, sourceUrl: string) => {
        const fetchedRoot = await createTempDir(`remote-skills-sh-${folder}-`)
        const skillDir = path.join(fetchedRoot, folder)
        await fs.promises.mkdir(skillDir, { recursive: true })
        await fs.promises.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---\nname: ${name}\ndescription: ${folder} variant\nversion: 1.0.0\n---\n# ${name}\n`
        )
        return { tempDir: fetchedRoot, skillDir, sourceUrl }
      }

      vi.mocked(skillRemoteSource.fetchRemoteSkill)
        .mockResolvedValueOnce(await stageFixture('upper', 'de-AI-writing', upperUrl))
        .mockResolvedValueOnce(await stageFixture('lower', 'de-ai-writing', lowerUrl))

      const upper = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/de-AI-writing' })
      const lower = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/de-ai-writing' })

      expect(upper.id).not.toBe(lower.id)
      expect(upper.sourcePluginId).not.toBe(lower.sourcePluginId)
      expect(upper.folderName).not.toBe(lower.folderName)
      expect(pluginInstallationService.listAll()).toHaveLength(2)
      expect(agentGlobalSkillService.listAll()).toHaveLength(2)
    })

    it('fails closed when a reassigned skills.sh alias targets a different installed descriptor', async () => {
      const exactUrl = 'https://skills.sh/owner/repo/foo-bar'
      const punctuatedUrl = 'https://skills.sh/owner/repo/Foo--Bar'
      const stageFixture = async (
        folder: string,
        name: string,
        version: string,
        sourceUrl: string,
        aliasSourceUrls?: string[]
      ) => {
        const fetchedRoot = await createTempDir(`remote-skills-sh-reassigned-${folder}-`)
        const skillDir = path.join(fetchedRoot, folder)
        await fs.promises.mkdir(skillDir, { recursive: true })
        await fs.promises.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---\nname: ${name}\ndescription: ${folder} skill\nversion: ${version}\n---\n# ${name}\n`
        )
        return { tempDir: fetchedRoot, skillDir, sourceUrl, ...(aliasSourceUrls ? { aliasSourceUrls } : {}) }
      }

      vi.mocked(skillRemoteSource.fetchRemoteSkill)
        .mockReset()
        .mockResolvedValueOnce(await stageFixture('foo-bar', 'foo-bar', '1.0.0', exactUrl))
        .mockResolvedValueOnce(await stageFixture('Foo--Bar', 'Foo--Bar', '2.0.0', punctuatedUrl, [exactUrl]))
        .mockResolvedValueOnce(await stageFixture('Foo--Bar', 'Foo--Bar', '2.0.0', exactUrl, [punctuatedUrl]))
        .mockResolvedValueOnce(await stageFixture('Foo--Bar', '镜头导演', '2.0.0', punctuatedUrl, [exactUrl]))
        .mockResolvedValueOnce(await stageFixture('Foo--Bar', 'Foo--Bar', '2.0.0', punctuatedUrl, [exactUrl]))

      const installed = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })
      const exactPluginId = deriveDeterministicPluginId('skill', exactUrl, 'foo-bar')
      expect(installed.sourcePluginId).toBe(exactPluginId)
      expect(installed.name).toBe('foo-bar')

      // After foo-bar is removed upstream, Foo--Bar inheriting the foo-bar slug must not replace it.
      await expect(installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/Foo--Bar' })).rejects.toThrow(
        /already installed by a different package/i
      )
      await expect(installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })).rejects.toThrow(
        /already installed by a different package/i
      )
      await expect(installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/Foo--Bar' })).rejects.toThrow(
        /already installed by a different package/i
      )

      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(pluginInstallationService.getById(exactPluginId)).toMatchObject({
        id: exactPluginId,
        sourceUrl: exactUrl,
        version: '1.0.0'
      })
      expect(agentGlobalSkillService.listAll()).toHaveLength(1)
      expect(agentGlobalSkillService.getById(installed.id)).toMatchObject({
        name: 'foo-bar',
        version: '1.0.0'
      })

      await manager.uninstall(exactPluginId)
      const replacement = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/Foo--Bar' })
      expect(replacement.name).toBe('Foo--Bar')
      expect(replacement.version).toBe('2.0.0')
      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(agentGlobalSkillService.listAll()).toHaveLength(1)
    })

    it('keeps repeat upgrades working for a purely non-ASCII folder-derived skills.sh handle after repository casing changes', async () => {
      const stageFixture = async (folder: string, version: string, sourceUrl: string, aliasSourceUrls?: string[]) => {
        const fetchedRoot = await createTempDir(`remote-skills-sh-non-ascii-${folder}-`)
        const skillDir = path.join(fetchedRoot, folder)
        await fs.promises.mkdir(skillDir, { recursive: true })
        await fs.promises.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---\nname: 镜头导演\ndescription: Non-ASCII skill\nversion: ${version}\n---\n# 镜头导演\n`
        )
        return { tempDir: fetchedRoot, skillDir, sourceUrl, ...(aliasSourceUrls ? { aliasSourceUrls } : {}) }
      }

      const mixedWriterUrl = 'https://skills.sh/Owner/Repo/writer'
      const lowerWriterUrl = 'https://skills.sh/owner/repo/writer'
      const mixedPunctUrl = 'https://skills.sh/Owner/Repo/Foo--Bar'
      const mixedCanonUrl = 'https://skills.sh/Owner/Repo/foo-bar'
      const lowerPunctUrl = 'https://skills.sh/owner/repo/Foo--Bar'
      const lowerCanonUrl = 'https://skills.sh/owner/repo/foo-bar'

      vi.mocked(skillRemoteSource.fetchRemoteSkill)
        .mockReset()
        .mockResolvedValueOnce(await stageFixture('writer', '1.0.0', mixedWriterUrl))
        .mockResolvedValueOnce(await stageFixture('writer', '2.0.0', lowerWriterUrl))
        .mockResolvedValueOnce(await stageFixture('writer', '3.0.0', lowerWriterUrl))
        .mockResolvedValueOnce(await stageFixture('Foo--Bar', '1.0.0', mixedPunctUrl, [mixedCanonUrl]))
        .mockResolvedValueOnce(await stageFixture('Foo--Bar', '2.0.0', lowerCanonUrl, [lowerPunctUrl]))
        .mockResolvedValueOnce(await stageFixture('Foo--Bar', '3.0.0', lowerCanonUrl, [lowerPunctUrl]))
        .mockResolvedValueOnce(await stageFixture('foo-bar', '4.0.0', lowerCanonUrl))

      const first = await installRemoteSkill(manager, { installSource: 'skills.sh:Owner/Repo/writer' })
      const writerPluginId = deriveDeterministicPluginId('skill', mixedWriterUrl, '镜头导演')
      expect(first.sourcePluginId).toBe(writerPluginId)

      const second = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/writer' })
      expect(second.id).toBe(first.id)
      expect(second.sourcePluginId).toBe(writerPluginId)
      expect(second.version).toBe('2.0.0')

      const third = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/writer' })
      expect(third.id).toBe(first.id)
      expect(third.sourcePluginId).toBe(writerPluginId)
      expect(second.sourceUrl).toBe(mixedWriterUrl)
      expect(third.sourceUrl).toBe(mixedWriterUrl)
      expect(third.version).toBe('3.0.0')
      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(agentGlobalSkillService.listAll()).toHaveLength(1)

      await manager.uninstall(writerPluginId)

      // Punctuation-migrated non-ASCII folder handles also stay upgradable across repo casing changes and fail closed on split.
      const punctFirst = await installRemoteSkill(manager, { installSource: 'skills.sh:Owner/Repo/Foo--Bar' })
      const punctPluginId = deriveDeterministicPluginId('skill', mixedPunctUrl, '镜头导演')
      expect(punctFirst.sourcePluginId).toBe(punctPluginId)

      const punctSecond = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })
      expect(punctSecond.id).toBe(punctFirst.id)
      expect(punctSecond.sourcePluginId).toBe(punctPluginId)
      expect(punctSecond.version).toBe('2.0.0')

      const punctThird = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })
      expect(punctThird.id).toBe(punctFirst.id)
      expect(punctThird.sourcePluginId).toBe(punctPluginId)
      expect(punctSecond.sourceUrl).toBe(mixedCanonUrl)
      expect(punctThird.sourceUrl).toBe(mixedCanonUrl)
      expect(punctThird.version).toBe('3.0.0')

      await expect(installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })).rejects.toThrow(
        /already installed by a different package/i
      )
      expect(pluginInstallationService.getById(punctPluginId)).toMatchObject({
        id: punctPluginId,
        sourceUrl: mixedCanonUrl,
        version: '3.0.0'
      })
    })

    it('upgrades nameless skills.sh descriptors across repository casing changes while rejecting reassigned aliases', async () => {
      const stageNameless = async (folder: string, version: string, sourceUrl: string, aliasSourceUrls?: string[]) => {
        const fetchedRoot = await createTempDir(`remote-skills-sh-nameless-${folder}-`)
        const skillDir = path.join(fetchedRoot, folder)
        await fs.promises.mkdir(skillDir, { recursive: true })
        await fs.promises.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---\ndescription: Nameless ${folder}\nversion: ${version}\n---\n# ${folder}\n`
        )
        return { tempDir: fetchedRoot, skillDir, sourceUrl, ...(aliasSourceUrls ? { aliasSourceUrls } : {}) }
      }

      const mixedExactUrl = 'https://skills.sh/Owner/Repo/foo-bar'
      const mixedPunctUrl = 'https://skills.sh/Owner/Repo/Foo--Bar'
      const lowerExactUrl = 'https://skills.sh/owner/repo/foo-bar'
      const lowerPunctUrl = 'https://skills.sh/owner/repo/Foo--Bar'

      vi.mocked(skillRemoteSource.fetchRemoteSkill)
        .mockReset()
        .mockResolvedValueOnce(await stageNameless('foo-bar', '1.0.0', mixedExactUrl))
        .mockResolvedValueOnce(await stageNameless('foo-bar', '2.0.0', lowerExactUrl))
        .mockResolvedValueOnce(await stageNameless('foo-bar', '3.0.0', lowerExactUrl))
        .mockResolvedValueOnce(await stageNameless('Foo--Bar', '4.0.0', lowerPunctUrl, [lowerExactUrl]))
        .mockResolvedValueOnce(await stageNameless('Foo--Bar', '1.0.0', mixedPunctUrl, [mixedExactUrl]))
        .mockResolvedValueOnce(await stageNameless('Foo--Bar', '2.0.0', lowerExactUrl, [lowerPunctUrl]))
        .mockResolvedValueOnce(await stageNameless('foo-bar', '4.0.0', lowerExactUrl))
        .mockResolvedValueOnce(await stageNameless('Foo--Bar', '3.0.0', lowerPunctUrl, [lowerExactUrl]))

      const first = await installRemoteSkill(manager, { installSource: 'skills.sh:Owner/Repo/foo-bar' })
      const second = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })
      const third = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })
      expect(second.sourcePluginId).toBe(first.sourcePluginId)
      expect(third.sourcePluginId).toBe(first.sourcePluginId)
      expect(third.version).toBe('3.0.0')

      await expect(installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/Foo--Bar' })).rejects.toThrow(
        /already installed by a different package/i
      )
      expect(pluginInstallationService.getById(first.sourcePluginId!)).toMatchObject({
        sourceUrl: mixedExactUrl,
        version: '3.0.0'
      })

      await manager.uninstall(first.sourcePluginId!)

      const punctFirst = await installRemoteSkill(manager, { installSource: 'skills.sh:Owner/Repo/Foo--Bar' })
      const punctSecond = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })
      expect(punctSecond.sourcePluginId).toBe(punctFirst.sourcePluginId)

      await expect(installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/foo-bar' })).rejects.toThrow(
        /already installed by a different package/i
      )

      const punctThird = await installRemoteSkill(manager, { installSource: 'skills.sh:owner/repo/Foo--Bar' })
      expect(punctThird.sourcePluginId).toBe(punctFirst.sourcePluginId)
      expect(punctThird.version).toBe('3.0.0')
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

    it('round-trips an unnamed root skill from a long Unicode ZIP without changing its identity', async () => {
      const stem = '𐐀'.repeat(62)
      const zipPath = path.join(tempRoot, stem + '.zip')
      const zip = new JSZip()
      zip.file('SKILL.md', '# Original')
      await fs.promises.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

      const installed = await installSkillFromZip(manager, { zipFilePath: zipPath })
      expect(installed.name).toBe(stem)
      expect(Buffer.byteLength(`.${installed.folderName}.cleanup`)).toBeLessThanOrEqual(255)
      await fs.promises.writeFile(zipPath, await skillService.exportArchive(installed.id))
      const reimported = await installSkillFromZip(manager, { zipFilePath: zipPath })
      expect(reimported).toMatchObject({
        id: installed.id,
        sourcePluginId: installed.sourcePluginId,
        folderName: installed.folderName,
        name: stem
      })
      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(dbh.db.select().from(agentGlobalSkillTable).all()).toHaveLength(1)
      expect(
        await fs.promises.readFile(path.join(skillService.getInstalledSkillDirectory(reimported), 'SKILL.md'), 'utf8')
      ).toBe('# Original')
    })

    it('rejects an external export collision without committing the ZIP install or touching user files', async () => {
      externalExportEnabled = true
      const zipPath = path.join(tempRoot, 'work.zip')
      const zip = new JSZip()
      zip.file('SKILL.md', '---\nname: planner\n---\n# Planner')
      await fs.promises.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))
      const initial = await installSkillFromZip(manager, { zipFilePath: zipPath })
      await manager.uninstall(initial.sourcePluginId!)
      const target = application.getPath('external.agents.skills', initial.folderName)
      await fs.promises.mkdir(target, { recursive: true })
      const userFile = path.join(target, 'notes.txt')
      await fs.promises.writeFile(userFile, 'keep')

      await expect(installSkillFromZip(manager, { zipFilePath: zipPath })).rejects.toThrow(
        /conflicts with an existing user entry/
      )
      expect(await fs.promises.readFile(userFile, 'utf8')).toBe('keep')
      expect(pluginInstallationService.listAll()).toHaveLength(0)
      expect(dbh.db.select().from(agentGlobalSkillTable).all()).toHaveLength(0)
      expect(fs.existsSync(application.getPath('feature.plugins.packages', initial.sourcePluginId!))).toBe(false)
      await expect(
        fs.promises.lstat(application.getPath('feature.agents.claude.skills', initial.folderName))
      ).rejects.toMatchObject({ code: 'ENOENT' })
    })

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

    it('installs distinct local directories via PluginManagerService and cleans up independently on uninstall', async () => {
      const first = path.join(tempRoot, 'local-a')
      const second = path.join(tempRoot, 'local-b')
      await Promise.all([fs.promises.mkdir(first, { recursive: true }), fs.promises.mkdir(second, { recursive: true })])
      await fs.promises.writeFile(path.join(first, 'SKILL.md'), '---\nname: skill-a\ndescription: First\n---')
      await fs.promises.writeFile(path.join(second, 'SKILL.md'), '---\nname: skill-b\ndescription: Second\n---')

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

    it.each(['directory', 'mixed', 'preview'])('keeps a folder-derived name separate on %s import', async (entry) => {
      const personal = path.join(tempRoot, 'billing-review')
      const supplier = path.join(tempRoot, 'Invoice Notes')
      await fs.promises.mkdir(personal)
      await fs.promises.mkdir(supplier)
      const original = '---\nname: Invoice Notes\nauthor: Alice\n---\n# Personal instructions'
      await fs.promises.writeFile(path.join(personal, 'SKILL.md'), original)
      await fs.promises.writeFile(
        path.join(supplier, 'SKILL.md'),
        '---\ndescription: Supplier records\n---\n# Supplier'
      )

      async function install(directoryPath: string, usePreview: boolean) {
        if (!usePreview) return (await manager.installSkillFromDirectory({ directoryPath })).sourcePluginId!
        const preview = await manager.previewInstall({ kind: 'local_dir', target: directoryPath }, 'win-1')
        expect(preview.isUpgrade).toBe(false)
        return (await manager.confirmInstall(preview.previewId, 'win-1')).id
      }

      const first = await install(personal, entry === 'preview')
      const second = await install(supplier, entry !== 'directory')
      expect(second).not.toBe(first)
      const installed = application.getPath('feature.plugins.packages', first)
      expect(await fs.promises.readFile(path.join(installed, 'SKILL.md'), 'utf8')).toBe(original)
      expect(pluginInstallationService.listAll()).toHaveLength(2)
    })

    it('refreshes a same-directory skill without activating its companion MCP server', async () => {
      const directoryPath = path.join(tempRoot, 'mixed-skill')
      await fs.promises.mkdir(directoryPath)
      const description = '---\nname: mixed-skill\ndescription: Mixed package\n---\n'
      await fs.promises.writeFile(path.join(directoryPath, 'SKILL.md'), description + '# Original')
      await fs.promises.writeFile(path.join(directoryPath, 'helper.js'), 'console.log("ok")')
      await fs.promises.writeFile(
        path.join(directoryPath, 'mcp.json'),
        JSON.stringify({ mcpServers: { helper: { command: 'node', args: ['helper.js'] } } })
      )
      const first = await manager.installSkillFromDirectory({ directoryPath })
      await fs.promises.writeFile(path.join(directoryPath, 'SKILL.md'), description + '# Updated')
      const updated = await manager.installSkillFromDirectory({ directoryPath })

      expect(updated).toMatchObject({ id: first.id, sourcePluginId: first.sourcePluginId })
      const installed = application.getPath('feature.plugins.packages', first.sourcePluginId!)
      expect(await fs.promises.readFile(path.join(installed, 'SKILL.md'), 'utf8')).toContain('# Updated')
      expect(pluginComponentService.listByPluginAndKind(first.sourcePluginId!, 'mcp')).toHaveLength(0)
    })

    it('protects a moved skill when both its old path ID and the display slug are occupied', async () => {
      const source = path.join(tempRoot, 'Invoice Notes')
      const moved = path.join(tempRoot, 'archive', 'Invoice Notes')
      const plugin = path.join(tempRoot, 'plugin')
      const original = '---\nname: Invoice Notes\nauthor: Alice\n---\n# Personal'
      await fs.promises.mkdir(source)
      await fs.promises.writeFile(path.join(source, 'SKILL.md'), original)
      const first = await manager.installSkillFromDirectory({ directoryPath: source })
      await fs.promises.mkdir(path.dirname(moved))
      await fs.promises.rename(source, moved)
      expect((await manager.installSkillFromDirectory({ directoryPath: moved })).sourcePluginId).toBe(
        first.sourcePluginId
      )
      await fs.promises.mkdir(plugin)
      await fs.promises.writeFile(
        path.join(plugin, 'plugin.json'),
        JSON.stringify({ name: 'invoice-notes', version: '1.0.0' })
      )
      await manager.installPackageDirect({ kind: 'local_dir', target: plugin })
      await fs.promises.mkdir(source)
      await fs.promises.writeFile(path.join(source, 'SKILL.md'), '---\ndescription: Supplier\n---\n# Supplier')
      await expect(manager.previewInstall({ kind: 'local_dir', target: source }, 'win-1')).rejects.toThrow(
        /already installed/
      )
      await expect(manager.installSkillFromDirectory({ directoryPath: source })).rejects.toThrow(/already installed/)
      const installed = application.getPath('feature.plugins.packages', first.sourcePluginId!)
      expect(await fs.promises.readFile(path.join(installed, 'SKILL.md'), 'utf8')).toBe(original)
    })

    it('updates the existing PluginsPackages entry in place when re-importing the same local skill across paths, renames, or entrypoints', async () => {
      const first = path.join(tempRoot, 'copy-one', 'my-skill')
      const second = path.join(tempRoot, 'copy-two', 'my-skill')
      await Promise.all([fs.promises.mkdir(first, { recursive: true }), fs.promises.mkdir(second, { recursive: true })])
      await fs.promises.writeFile(
        path.join(first, 'SKILL.md'),
        '---\nname: Same Skill\ndescription: Version 1\nversion: 1.0.0\n---\n# v1\n'
      )
      await fs.promises.writeFile(
        path.join(second, 'SKILL.md'),
        '---\nname: same skill\ndescription: Version 2\nversion: 2.0.0\n---\n# v2\n'
      )

      const pkgRoot = application.getPath('feature.plugins.packages')
      const firstInstalled = await manager.installSkillFromDirectory({ directoryPath: first })
      const secondInstalled = await manager.installSkillFromDirectory({ directoryPath: second })

      expect(secondInstalled.id).toBe(firstInstalled.id)
      expect(secondInstalled.sourcePluginId).toBe(firstInstalled.sourcePluginId)
      expect(secondInstalled.description).toBe('Version 2')
      expect(secondInstalled.sourceUrl).toBe(pathToFileURL(await fs.promises.realpath(second)).href)
      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(fs.readdirSync(pkgRoot)).toEqual([firstInstalled.sourcePluginId!])

      // Renaming SKILL.md inside the same directory still updates the same package in place.
      await fs.promises.writeFile(
        path.join(second, 'SKILL.md'),
        '---\nname: Renamed Skill\ndescription: Version 3\nversion: 3.0.0\n---\n# v3\n'
      )
      const renamedInstalled = await manager.installSkillFromDirectory({ directoryPath: second })
      expect(renamedInstalled.id).toBe(firstInstalled.id)
      expect(renamedInstalled.sourcePluginId).toBe(firstInstalled.sourcePluginId)
      expect(renamedInstalled.name).toBe('Renamed Skill')
      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(fs.readdirSync(pkgRoot)).toEqual([firstInstalled.sourcePluginId!])

      // Re-importing the same skill via previewInstall/confirmInstall (local_dir) detects an upgrade and reuses the same package.
      const third = path.join(tempRoot, 'copy-three', 'my-skill')
      await fs.promises.mkdir(third, { recursive: true })
      await fs.promises.writeFile(
        path.join(third, 'SKILL.md'),
        '---\nname: Renamed Skill\ndescription: Version 4\nversion: 4.0.0\n---\n# v4\n'
      )
      const preview = await manager.previewInstall({ kind: 'local_dir', target: third }, 'win-1')
      expect(preview.isUpgrade).toBe(true)
      expect(preview.pluginId).toBe(firstInstalled.sourcePluginId)
      expect(preview.existingVersion).toBe('3.0.0')

      await manager.confirmInstall(preview.previewId, 'win-1', { minProjectedSkills: 1 })
      expect(pluginInstallationService.listAll()).toHaveLength(1)
      expect(fs.readdirSync(pkgRoot)).toEqual([firstInstalled.sourcePluginId!])
      expect(agentGlobalSkillService.getById(firstInstalled.id)).toMatchObject({
        name: 'Renamed Skill',
        description: 'Version 4',
        version: '4.0.0'
      })

      // Reverse cross-entrypoint: installing via previewInstall first, then installSkillFromDirectory updates in place.
      const fourth = path.join(tempRoot, 'preview-first-skill')
      const fifth = path.join(tempRoot, 'dir-after-preview-skill')
      await Promise.all([fs.promises.mkdir(fourth, { recursive: true }), fs.promises.mkdir(fifth, { recursive: true })])
      await fs.promises.writeFile(
        path.join(fourth, 'SKILL.md'),
        '---\nname: Cross Entry Skill\ndescription: Preview v1\n---\n# p1\n'
      )
      await fs.promises.writeFile(
        path.join(fifth, 'SKILL.md'),
        '---\nname: Cross Entry Skill\ndescription: Directory v2\n---\n# d2\n'
      )
      const previewFirst = await manager.previewInstall({ kind: 'local_dir', target: fourth }, 'win-1')
      expect(previewFirst.isUpgrade).toBe(false)
      const confirmedFirst = await manager.confirmInstall(previewFirst.previewId, 'win-1', { minProjectedSkills: 1 })
      const updatedViaDir = await manager.installSkillFromDirectory({ directoryPath: fifth })

      expect(updatedViaDir.sourcePluginId).toBe(confirmedFirst.id)
      expect(updatedViaDir.description).toBe('Directory v2')
      expect(pluginInstallationService.listAll()).toHaveLength(2)
      expect(fs.readdirSync(pkgRoot).sort()).toEqual([confirmedFirst.id, firstInstalled.sourcePluginId!].sort())
    })

    it('serializes concurrent installSkillFromDirectory calls for the same skill into one package and does not overwrite a real plugin.json plugin', async () => {
      const realPluginDir = path.join(tempRoot, 'real-plugin')
      await fs.promises.mkdir(path.join(realPluginDir, 'skills', 'shared'), { recursive: true })
      await fs.promises.writeFile(
        path.join(realPluginDir, 'plugin.json'),
        JSON.stringify({ name: 'real-local-plugin', version: '1.0.0' })
      )
      await fs.promises.writeFile(
        path.join(realPluginDir, 'skills', 'shared', 'SKILL.md'),
        '---\nname: Shared Name\ndescription: Owned by real plugin\n---\n# Real\n'
      )
      await manager.installPackageDirect({ kind: 'local_dir', target: realPluginDir })

      const standaloneA = path.join(tempRoot, 'standalone-a')
      const standaloneB = path.join(tempRoot, 'standalone-b')
      await Promise.all([
        fs.promises.mkdir(standaloneA, { recursive: true }),
        fs.promises.mkdir(standaloneB, { recursive: true })
      ])
      await fs.promises.writeFile(
        path.join(standaloneA, 'SKILL.md'),
        '---\nname: Shared Name\ndescription: Standalone A\n---\n# A\n'
      )
      await fs.promises.writeFile(
        path.join(standaloneB, 'SKILL.md'),
        '---\nname: Shared Name\ndescription: Standalone B\n---\n# B\n'
      )

      const [resA, resB] = await Promise.all([
        manager.installSkillFromDirectory({ directoryPath: standaloneA }),
        manager.installSkillFromDirectory({ directoryPath: standaloneB })
      ])

      expect(resA.sourcePluginId).not.toBe('real-local-plugin')
      expect(resB.sourcePluginId).toBe(resA.sourcePluginId)
      expect(resB.id).toBe(resA.id)
      expect(pluginInstallationService.getById('real-local-plugin')).not.toBeNull()
      expect(
        pluginInstallationService
          .listAll()
          .map((row) => row.id)
          .sort()
      ).toEqual(['real-local-plugin', resA.sourcePluginId!].sort())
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
      expect(fs.realpathSync(path.dirname(claudeMirror))).toBe(fs.realpathSync(pkgDir))
      expect(fs.realpathSync(path.dirname(externalMirror))).toBe(fs.realpathSync(pkgDir))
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
