import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { Mutex } from 'async-mutex'

import { application } from '@application'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'
import { runPathMutationExclusive } from '@main/services/file'
import { isOutsidePath, isPathInside } from '@main/utils/file'
import { copyDirectoryRecursive } from '@main/utils/fileOperations'
import { directoryExists } from '@main/utils/legacyFile'
import { findAllSkillDirectories, findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'
import { getShellEnv } from '@main/utils/shellEnv'
import type { InstalledSkill, ListSkillsQuery } from '@shared/data/api/schemas/skills'
import { skillErrorCodes } from '@shared/ipc/errors/skill'
import type { SkillCatalogEntry } from '@shared/types/skill'
import type {
  SkillImportSystemOptions,
  SkillInstallFromDirectoryOptions,
  SkillInstallFromZipOptions,
  SkillInstallOptions,
  SkillRemoteUpdateCheck,
  SkillToggleOptions,
  SystemSkillCandidate,
  SystemSkillPlacement
} from '@shared/types/skill'
import type { MarketplaceInstallResult, MarketplaceSkillDetail } from '@shared/types/skillMarketplace'
import { marketplaceSkillNamespace, marketplaceSkillSource } from '@shared/utils/cherrySkillMarketplace'
import {
  hasSkillLocalUpdateProvenance,
  hasSkillRemoteUpdateProvenance,
  isSkillDirectoryContentHash,
  parseSkillSourceUrl,
  SKILL_DIRECTORY_CONTENT_HASH_PREFIX,
  SKILL_DIRECTORY_CONTENT_HASH_PREFIX_V2
} from '@shared/utils/skillMarketplace'
import { skillInstallIdentity, subscriptionMemberSource } from '@shared/utils/skillSubscription'

import { downloadMarketplaceSkill, downloadSkillPackage, getMarketplaceSkill } from './cherrySkillMarketplace'
import {
  assertSkillDirectoryWithinLimits,
  exportSkillArchive,
  extractZip,
  resolveSkillDirectory,
  validateZipFile
} from './skillArchive'
import { isSkillExternallyExportable } from './skillExportPolicy'
import { SkillImportError } from './SkillImportError'
import { type PreparedSkillInstall, SkillInstaller } from './SkillInstaller'
import { createTempDir, normalizeFolderKey, safeRemoveDirectory, sanitizeFolderName } from './skillPaths'
import { fetchRemoteSkill } from './skillRemoteSource'
import { buildSystemSkillSources } from './systemSkillSources'

const logger = loggerService.withContext('SkillService')

const SKILLS_PLUGIN_MANIFEST = `${JSON.stringify({ name: 'cherry-studio-skills' }, null, 2)}\n`
const BUILTIN_VERSION_FILE = '.version'

export interface PreparedPluginSkillsSync {
  readonly skills: InstalledSkill[]
  commit(): Promise<void>
  rollback(): Promise<void>
}

export function resolvePluginSkillFolderName(pluginId: string, skillFolderName: string): string {
  const baseName = skillFolderName === pluginId ? pluginId : `${pluginId}--${skillFolderName}`
  return sanitizeFolderName(baseName)
}

type SkillRemoteUpdateErrorCode = (typeof skillErrorCodes)[keyof typeof skillErrorCodes]

export class SkillRemoteUpdateError extends Error {
  constructor(
    readonly code: SkillRemoteUpdateErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'SkillRemoteUpdateError'
  }
}

/**
 * Skill management service.
 *
 * Skills are stored in `{dataPath}/Skills/{folderName}/` — the app-owned canonical
 * library. They are mirrored into `CLAUDE_CONFIG_DIR/skills` (where the Claude Agent
 * SDK discovers them) at install / uninstall / startup reconcile — see `linkMirror` /
 * `reconcileSkills`. Per-session the SDK is given only a name whitelist
 * (`buildClaudeSkillScope`), so the mirror is never mutated at session-build time.
 *
 * Skill library metadata lives in `agent_global_skill`. Per-agent enablement
 * state lives in the `agent_skill` join table.
 */
export class SkillService {
  private readonly installer: SkillInstaller
  // Serializes every library mutation — install / uninstall / builtin sync / reconcile — so a
  // reconcile can't read a mid-mutation snapshot (and, e.g., prune a row an install just wrote).
  private readonly mutationLock = new Mutex()
  // Dedupes concurrent reconcile-on-open triggers onto a single run.
  private reconcileInFlight: Promise<void> | null = null
  private pendingPreparedPluginSyncs = 0
  private readonly marketplaceInstalls = new Map<string, Promise<MarketplaceInstallResult>>()

  constructor() {
    this.installer = new SkillInstaller()
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  /**
   * List installed skills.
   *
   * Without `agentId`, the global catalog includes disabled skills and forces
   * `isEnabled` to false. With `agentId`, globally disabled skills are omitted
   * and `isEnabled` reflects the per-agent state of the remaining skills.
   */
  async getById(id: string): Promise<InstalledSkill | null> {
    return agentGlobalSkillService.getById(id)
  }

  async exportArchive(id: string): Promise<Uint8Array> {
    return this.mutationLock.runExclusive(async () => {
      const skill = agentGlobalSkillService.getById(id)
      if (!skill) throw new Error(`Skill not found: ${id}`)
      return exportSkillArchive(this.getInstalledSkillDirectory(skill))
    })
  }

  async list(query: ListSkillsQuery = {}): Promise<InstalledSkill[]> {
    return agentGlobalSkillService.list(query)
  }

  /** Enable or disable a skill for a specific agent. */
  toggle(options: SkillToggleOptions): InstalledSkill | null {
    const skill = agentGlobalSkillService.getById(options.skillId)
    if (!skill) return null

    agentGlobalSkillService.upsertJoin(options.agentId, options.skillId, options.isEnabled)

    return { ...skill, isEnabled: options.isEnabled }
  }

  /** Enable a skill across every existing agent. Used when a new builtin skill is installed. */
  enableForAllAgents(skillId: string): void {
    const agentIds = agentGlobalSkillService.upsertJoinForAllAgents(skillId, true)

    logger.info('Enabled skill for all agents', { skillId, agentCount: agentIds.length })
  }

  async uninstallByFolderName(folderName: string): Promise<void> {
    const skill = agentGlobalSkillService.getByFolderName(folderName)
    if (!skill) {
      throw new Error(`Skill not found by folder name: ${folderName}`)
    }
    await this.uninstall(skill.id)
  }

  async getByFolderName(name: string): Promise<InstalledSkill | null> {
    const folderName = sanitizeFolderName(name)
    return agentGlobalSkillService.getByFolderName(folderName)
  }

  /** Resolve the app-owned directory for an installed skill. */
  getInstalledSkillDirectory(skill: Pick<InstalledSkill, 'folderName' | 'source' | 'sourceUrl'>): string {
    const rootPath = path.resolve(application.getPath('feature.agents.skills'))
    const skillPath = path.resolve(rootPath, skill.folderName)
    const relativePath = path.relative(rootPath, skillPath)
    if (!relativePath || isOutsidePath(relativePath)) {
      throw new Error(`Invalid managed Skill folder: ${skill.folderName}`)
    }
    return skillPath
  }

  /** Classify only registered skills, following symlinks rather than import provenance. */
  async listCatalog(query: Pick<ListSkillsQuery, 'search'> = {}): Promise<SkillCatalogEntry[]> {
    const skills = agentGlobalSkillService.list(query)
    if (skills.length === 0) return []
    const realPath = async (directory: string): Promise<string | undefined> => {
      try {
        return await fs.promises.realpath(directory)
      } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
        throw error
      }
    }
    const env = await getShellEnv()
    const roots = await Promise.all(
      [
        application.getPath('feature.agents.skills'),
        ...buildSystemSkillSources(application.getPath('sys.home'), env).map((source) => source.directoryPath)
      ].map(realPath)
    )
    return Promise.all(
      skills.map(async (skill): Promise<SkillCatalogEntry> => {
        if (skill.source === 'builtin') return { ...skill, scope: 'builtin' }
        const directory = await realPath(this.getInstalledSkillDirectory(skill))
        const scope = directory && roots.some((root) => root && isPathInside(directory, root)) ? 'system' : 'local'
        return { ...skill, scope }
      })
    )
  }

  /** Local plugin bridge used when the SDK user setting source must remain isolated. */
  getSkillPluginDirectory(): string {
    return path.dirname(this.getMirrorRoot())
  }

  async uninstall(skillId: string): Promise<void> {
    return this.mutationLock.runExclusive(async () => {
      const skill = agentGlobalSkillService.getById(skillId)
      if (!skill) {
        throw new Error(`Skill not found: ${skillId}`)
      }
      await this.uninstallLocked(skill)
    })
  }

  /** Remove an app-owned conditional builtin without touching a colliding user skill. */
  async uninstallBuiltinSkill(folderName: string, namespace: string): Promise<boolean> {
    return this.mutationLock.runExclusive(async () => {
      const skill = this.findCatalogSkillCaseInsensitive(sanitizeFolderName(folderName))
      if (!skill) return false
      if (skill.source !== 'builtin' || skill.namespace !== namespace) {
        throw new Error(
          `Skill folder "${folderName}" is not owned by builtin namespace "${namespace}"; refusing to remove it.`
        )
      }
      await this.uninstallLocked(skill)
      return true
    })
  }

  /**
   * Pre-validate and stage plugin-bundled skills without finalizing DB deletions or backup cleanups
   * until `commit()` is called, allowing multi-step plugin installs to roll back cleanly on failure.
   */
  async preparePluginSkillsSync(
    pluginId: string,
    skills: ReadonlyArray<{
      readonly folderName: string
      readonly sourceDir: string
      readonly sourceUrl: string | null
    }>,
    enabled: boolean
  ): Promise<PreparedPluginSkillsSync> {
    return this.mutationLock.runExclusive(async () => {
      const previous = agentGlobalSkillService.listBySourcePluginId(pluginId)
      const seenFolderKeys = new Map<string, string>()

      type ValidatedPlanItem = {
        readonly skill: (typeof skills)[number]
        readonly existing: InstalledSkill | null
        readonly destFolderName: string
        readonly destPath: string
        readonly metadata: Awaited<ReturnType<typeof parseSkillMetadata>>
        readonly contentHash: string
      }

      const plan: ValidatedPlanItem[] = []

      // Phase 1: Validate collisions, foreign ownership, metadata, and hashes BEFORE any disk or DB write.
      for (const skill of skills) {
        const desiredFolderName = resolvePluginSkillFolderName(pluginId, skill.folderName)
        const folderKey = normalizeFolderKey(desiredFolderName)
        const collidingInput = seenFolderKeys.get(folderKey)
        if (collidingInput !== undefined) {
          throw new Error(
            `Plugin "${pluginId}" has colliding managed skill folder "${desiredFolderName}" for "${collidingInput}" and "${skill.folderName}".`
          )
        }
        seenFolderKeys.set(folderKey, skill.folderName)

        const existing = this.findCatalogSkillCaseInsensitive(desiredFolderName)
        if (existing && existing.sourcePluginId !== pluginId) {
          throw new Error(
            `Skill folder "${desiredFolderName}" is already owned by another source (${existing.source}); refusing to overwrite it for plugin "${pluginId}".`
          )
        }

        const destFolderName = existing?.folderName ?? desiredFolderName
        const storageEntry = await this.findStorageFolderCaseInsensitive(destFolderName)
        if (!existing && storageEntry) {
          throw new Error(
            `Skill folder "${destFolderName}" conflicts with an existing library directory "${storageEntry}".`
          )
        }

        const metadata = await parseSkillMetadata(skill.sourceDir, skill.folderName, 'skills')
        const contentHash = await this.installer.computeContentHash(skill.sourceDir)
        const destPath = this.getSkillStoragePath(destFolderName)

        plan.push({ skill, existing, destFolderName, destPath, metadata, contentHash })
      }

      type StagedItem = {
        readonly destFolderName: string
        readonly prepared: PreparedSkillInstall
        readonly previousSnapshot: InstalledSkill | null
        readonly skillId: string
      }

      const stagedItems: StagedItem[] = []
      const insertedRecords: Array<{ id: string; destFolderName: string }> = []
      const updatedRecords: Array<{ id: string; destFolderName: string; previous: InstalledSkill }> = []
      let dbApplied = false

      const rollbackStaged = async () => {
        for (const rec of insertedRecords) {
          await this.unlinkMirror(rec.destFolderName).catch(() => false)
        }
        if (dbApplied) {
          application.get('DbService').withWriteTx((tx) => {
            for (const rec of insertedRecords) {
              agentGlobalSkillService.deleteByIdTx(tx, rec.id)
            }
            for (const rec of updatedRecords) {
              agentGlobalSkillService.updateTx(tx, rec.id, {
                name: rec.previous.name,
                description: rec.previous.description,
                author: rec.previous.author,
                version: rec.previous.version,
                tags: rec.previous.sourceTags ?? [],
                contentHash: rec.previous.contentHash,
                source: rec.previous.source,
                sourceUrl: rec.previous.sourceUrl,
                sourcePluginId: rec.previous.sourcePluginId ?? null,
                namespace: rec.previous.namespace,
                isEnabled: rec.previous.isGlobalEnabled
              })
            }
          })
        }
        for (let i = stagedItems.length - 1; i >= 0; i -= 1) {
          await stagedItems[i].prepared.rollback().catch((err) => {
            logger.warn('Failed to roll back staged plugin skill folder', {
              pluginId,
              folderName: stagedItems[i].destFolderName,
              error: err
            })
          })
        }
        for (const rec of updatedRecords) {
          await this.linkMirror(rec.destFolderName).catch(() => false)
        }
      }

      // Hold off reconcile interrupted-install recovery while this prepared handle is awaiting commit/rollback.
      this.pendingPreparedPluginSyncs += 1
      let activePendingRef = true
      const releasePendingRef = () => {
        if (!activePendingRef) return
        activePendingRef = false
        this.pendingPreparedPluginSyncs = Math.max(0, this.pendingPreparedPluginSyncs - 1)
      }

      const results: InstalledSkill[] = []
      const syncedIds = new Set<string>()

      try {
        for (const item of plan) {
          await fs.promises.mkdir(path.dirname(item.destPath), { recursive: true })
          const prepared = await this.installer.prepareInstall(item.skill.sourceDir, item.destPath)
          stagedItems.push({
            destFolderName: item.destFolderName,
            prepared,
            previousSnapshot: item.existing,
            skillId: item.existing?.id ?? ''
          })
          await this.normalizeSkillMdCasing(item.destPath)
        }

        application.get('DbService').withWriteTx((tx) => {
          for (const item of plan) {
            const tags = item.metadata.tags ?? []
            if (item.existing) {
              updatedRecords.push({
                id: item.existing.id,
                destFolderName: item.destFolderName,
                previous: item.existing
              })
              agentGlobalSkillService.updateTx(tx, item.existing.id, {
                name: item.metadata.name,
                description: item.metadata.description ?? null,
                author: item.metadata.author ?? null,
                version: item.metadata.version ?? null,
                tags,
                contentHash: item.contentHash,
                source: 'plugin',
                sourceUrl: item.skill.sourceUrl,
                sourcePluginId: pluginId,
                namespace: pluginId,
                isEnabled: enabled
              })
              const updated = agentGlobalSkillService.getByIdTx(tx, item.existing.id)
              if (updated) {
                syncedIds.add(updated.id)
                results.push(updated)
              }
            } else {
              const row = agentGlobalSkillService.insertTx(tx, {
                name: item.metadata.name,
                description: item.metadata.description ?? null,
                folderName: item.destFolderName,
                source: 'plugin',
                sourceUrl: item.skill.sourceUrl,
                sourcePluginId: pluginId,
                namespace: pluginId,
                author: item.metadata.author ?? null,
                version: item.metadata.version ?? null,
                tags,
                contentHash: item.contentHash,
                isEnabled: enabled
              })
              insertedRecords.push({ id: row.id, destFolderName: item.destFolderName })
              const inserted = agentGlobalSkillService.getByIdTx(tx, row.id)
              if (!inserted) {
                throw new Error(`Failed to project plugin skill: ${item.metadata.name}`)
              }
              syncedIds.add(inserted.id)
              results.push(inserted)
            }
          }
          dbApplied = true
        })

        for (const item of plan) {
          await this.linkMirror(item.destFolderName, { throwOnError: true })
        }
      } catch (error) {
        try {
          await rollbackStaged()
        } finally {
          releasePendingRef()
        }
        throw error
      }

      let settled = false
      const staleSkills = previous.filter((stale) => !syncedIds.has(stale.id))

      return {
        skills: results,
        commit: async () => {
          await this.mutationLock.runExclusive(async () => {
            if (settled) return
            settled = true
            try {
              for (const item of stagedItems) {
                await item.prepared.commit()
              }
              for (const stale of staleSkills) {
                await this.uninstallLocked(stale)
                agentGlobalSkillService.notifySkillMembershipChange(stale.id)
              }
              for (const rec of updatedRecords) {
                agentGlobalSkillService.notifySkillProjectionChange(rec.id)
              }
              for (const rec of insertedRecords) {
                agentGlobalSkillService.notifySkillMembershipChange(rec.id)
              }
              logger.info('Synced plugin skills', { pluginId, count: results.length, enabled })
            } finally {
              releasePendingRef()
            }
          })
        },
        rollback: async () => {
          await this.mutationLock.runExclusive(async () => {
            if (settled) return
            settled = true
            try {
              await rollbackStaged()
            } finally {
              releasePendingRef()
            }
          })
        }
      }
    })
  }

  /**
   * Project a plugin package's bundled skills into the managed skill library.
   * Updates existing skills owned by `pluginId` in-place to preserve `agent_skill`
   * join rows, and removes stale skills previously projected by the same plugin.
   */
  async syncPluginSkills(
    pluginId: string,
    skills: ReadonlyArray<{
      readonly folderName: string
      readonly sourceDir: string
      readonly sourceUrl: string | null
    }>,
    enabled: boolean
  ): Promise<InstalledSkill[]> {
    const prepared = await this.preparePluginSkillsSync(pluginId, skills, enabled)
    try {
      await prepared.commit()
      return prepared.skills
    } catch (error) {
      await prepared.rollback()
      throw error
    }
  }

  /** Enable or disable all skills projected by a plugin package. */
  async setPluginSkillsEnabled(pluginId: string, enabled: boolean): Promise<void> {
    await this.mutationLock.runExclusive(async () => {
      const skills = agentGlobalSkillService.listBySourcePluginId(pluginId)
      for (const skill of skills) {
        agentGlobalSkillService.updateGlobalEnabled(skill.id, enabled)
      }
      logger.info('Updated plugin skills enabled state', { pluginId, count: skills.length, enabled })
    })
  }

  /** Remove all skills projected by a plugin package. */
  async removePluginSkills(pluginId: string): Promise<void> {
    await this.mutationLock.runExclusive(async () => {
      const skills = agentGlobalSkillService.listBySourcePluginId(pluginId)
      for (const skill of skills) {
        await this.uninstallLocked(skill)
        agentGlobalSkillService.notifySkillMembershipChange(skill.id)
      }
      logger.info('Removed plugin skills', { pluginId, count: skills.length })
    })
  }

  /**
   * Install from a marketplace installSource handle.
   * Format: "claude-plugins:{owner}/{repo}/{directoryPath}",
   * "skills.sh:{owner}/{repo}/{skillId}", "clawhub:{owner}/{slug}",
   * or "github:{https URL of the skill's SKILL.md}".
   */
  async install(options: SkillInstallOptions): Promise<InstalledSkill> {
    const [source, ...rest] = options.installSource.split(':')
    const fetched = await fetchRemoteSkill(source, rest.join(':'))

    try {
      const installed = await this.installSkillDir(fetched.skillDir, 'marketplace', fetched.sourceUrl)
      fetched.onInstalled?.()
      return installed
    } finally {
      await safeRemoveDirectory(fetched.tempDir)
    }
  }

  installMarketplace(id: string): Promise<MarketplaceInstallResult> {
    const pending = this.marketplaceInstalls.get(id)
    if (pending) return pending
    const task = this.installMarketplacePackage(id).finally(() => this.marketplaceInstalls.delete(id))
    this.marketplaceInstalls.set(id, task)
    return task
  }

  private async installMarketplacePackage(id: string): Promise<MarketplaceInstallResult> {
    const skill = await getMarketplaceSkill(id)
    const namespace = marketplaceSkillNamespace(id)
    const downloaded = await downloadMarketplaceSkill(skill)
    const result: MarketplaceInstallResult = {
      members: downloaded.directories.map(({ path, name }) => ({ path, name })),
      installed: [],
      alreadyInstalled: [],
      failed: []
    }
    try {
      await this.mutationLock.runExclusive(async () => {
        const existing = await this.list()
        for (const member of downloaded.directories) {
          const sourceUrl = marketplaceSkillSource(id, member.path)
          const installed = existing.find(
            (entry) => entry.source === 'marketplace' && entry.namespace === namespace && entry.sourceUrl === sourceUrl
          )
          if (installed) {
            result.alreadyInstalled.push(installed)
            continue
          }
          try {
            result.installed.push(
              await this.installSkillDirLocked(member.skillDir, 'marketplace', sourceUrl, { namespace })
            )
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            result.failed.push({ path: member.path, name: member.name, error: message })
            logger.warn('Failed to install marketplace member', { id, member: member.path, error: message })
          }
        }
      })
      return result
    } finally {
      await safeRemoveDirectory(downloaded.tempDir)
    }
  }

  async installSubscription(skill: MarketplaceSkillDetail): Promise<MarketplaceInstallResult> {
    const source = skill.subscription!
    const namespace = 'subscription:' + createHash('sha256').update(skillInstallIdentity(source.url)).digest('hex')
    const fetched = source.kind === 'github' ? await fetchRemoteSkill('github', source.url) : null
    const downloaded = fetched ? null : await downloadSkillPackage(source.url)
    const directories = fetched
      ? [{ path: '', name: skill.name.en, skillDir: fetched.skillDir }]
      : downloaded!.directories
    const result: MarketplaceInstallResult = {
      members: directories.map(({ path, name }) => ({ path, name })),
      installed: [],
      alreadyInstalled: [],
      failed: []
    }
    try {
      await this.mutationLock.runExclusive(async () => {
        const existing = await this.list()
        for (const member of directories) {
          const sourceUrl = fetched?.sourceUrl ?? subscriptionMemberSource(skill, member.path)
          const installed = existing.find(
            (entry) =>
              entry.source === 'marketplace' &&
              entry.sourceUrl &&
              skillInstallIdentity(entry.sourceUrl) === skillInstallIdentity(sourceUrl)
          )
          if (installed) {
            result.alreadyInstalled.push(installed)
            continue
          }
          try {
            result.installed.push(
              await this.installSkillDirLocked(
                member.skillDir,
                'marketplace',
                sourceUrl,
                source.kind === 'zip' ? { namespace } : undefined
              )
            )
          } catch (error) {
            result.failed.push({
              path: member.path,
              name: member.name,
              error: error instanceof Error ? error.message : String(error)
            })
          }
        }
      })
      return result
    } finally {
      await safeRemoveDirectory(fetched?.tempDir ?? downloaded!.tempDir)
    }
  }

  async installFromZip(options: SkillInstallFromZipOptions): Promise<InstalledSkill> {
    const { zipFilePath } = options
    logger.info('Installing skill from ZIP', { zipFilePath })

    await validateZipFile(zipFilePath)
    const canonicalZipPath = await fs.promises.realpath(zipFilePath)
    const sourceUrl = pathToFileURL(canonicalZipPath).href
    const tempDir = await createTempDir('zip-install')

    try {
      await extractZip(canonicalZipPath, tempDir)
      const skillDir = await resolveSkillDirectory(tempDir, null, null)
      await assertSkillDirectoryWithinLimits(skillDir)
      return await this.installSkillDir(skillDir, 'zip', sourceUrl)
    } finally {
      await safeRemoveDirectory(tempDir)
    }
  }

  async installFromDirectory(options: SkillInstallFromDirectoryOptions): Promise<InstalledSkill> {
    const { directoryPath } = options
    logger.info('Installing skill from directory', { directoryPath })

    if (!(await directoryExists(directoryPath))) {
      throw new SkillImportError('DIRECTORY_NOT_FOUND', `Directory not found: ${directoryPath}`)
    }

    const canonicalPath = await fs.promises.realpath(directoryPath)
    return this.installSkillDir(canonicalPath, 'local', pathToFileURL(canonicalPath).href)
  }

  /** List user-owned workspace skills from supported project skill roots. */
  async listLocal(workdir: string): Promise<Array<{ name: string; description?: string; filename: string }>> {
    const results: Array<{ name: string; description?: string; filename: string }> = []

    for (const skill of await this.listLocalSkillDirectories(workdir)) {
      try {
        const metadata = await parseSkillMetadata(skill.path, skill.name, 'skills', {
          calculateSize: false
        })
        results.push({ name: metadata.name, description: metadata.description, filename: skill.name })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        logger.warn('Failed to parse skill metadata; skipping', {
          skillsDir: path.dirname(skill.path),
          entry: skill.name,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }

    return results
  }

  /**
   * List only the directory names needed by the Claude SDK skills whitelist.
   * The SDK owns SKILL.md parsing; this path only verifies that a skill file
   * exists after applying the same local/symlink ownership filter as listLocal.
   */
  async listLocalFolderNames(workdir: string): Promise<string[]> {
    const names: string[] = []
    for (const skill of await this.listLocalSkillDirectories(workdir)) {
      if (await findSkillMdPath(skill.path)) names.push(skill.name)
    }
    return names
  }

  /** Resolve workspace skill directories for runtimes that accept explicit skill paths. */
  async listLocalSkillPaths(workdir: string): Promise<string[]> {
    const paths: string[] = []
    for (const skill of await this.listLocalSkillDirectories(workdir)) {
      if (await findSkillMdPath(skill.path)) paths.push(skill.path)
    }
    return paths
  }

  private async listLocalSkillDirectories(workdir: string): Promise<Array<{ name: string; path: string }>> {
    const results: Array<{ name: string; path: string }> = []
    const seenNames = new Set<string>()

    // Keep the existing Claude-specific root first when duplicate folder names exist.
    for (const skillsDir of [path.join(workdir, '.claude', 'skills'), path.join(workdir, '.agents', 'skills')]) {
      try {
        const entries = await fs.promises.readdir(skillsDir, { withFileTypes: true })
        for (const entry of entries) {
          if (seenNames.has(entry.name) || !(await this.isLocalSkillDirectoryEntry(skillsDir, entry))) continue
          seenNames.add(entry.name)
          results.push({ name: entry.name, path: path.join(skillsDir, entry.name) })
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        logger.warn('Failed to enumerate skills directory', {
          skillsDir,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }

    return results
  }

  /** Discover skills in known system-level CLI directories without copying them. */
  async discoverSystem(): Promise<SystemSkillCandidate[]> {
    const env = await getShellEnv()
    const sources = buildSystemSkillSources(application.getPath('sys.home'), env)
    const installed = agentGlobalSkillService.list()
    const installedByPath = new Map(
      installed.flatMap((skill) => {
        if (skill.source !== 'system' || !skill.sourceUrl?.startsWith('file:')) return []
        try {
          return [[fileURLToPath(skill.sourceUrl), skill] as const]
        } catch {
          return []
        }
      })
    )
    const installedByFolder = new Map(installed.map((skill) => [normalizeFolderKey(skill.folderName), skill]))
    const mirrorRoot = path.resolve(this.getMirrorRoot())
    const candidates = new Map<string, SystemSkillCandidate>()

    for (const source of sources) {
      if (path.resolve(source.directoryPath) === mirrorRoot) continue

      const skillDirectories = await findAllSkillDirectories(source.directoryPath, source.directoryPath)
      for (const skillDirectory of skillDirectories) {
        const entryPath = skillDirectory.folderPath
        try {
          const canonicalPath = await fs.promises.realpath(entryPath)
          if (await this.isManagedSkillTarget(canonicalPath)) continue

          const placement: SystemSkillPlacement = {
            sourceId: source.id,
            sourceName: source.name,
            directoryPath: entryPath
          }
          const duplicate = candidates.get(canonicalPath)
          if (duplicate) {
            duplicate.placements.push(placement)
            continue
          }

          const metadata = await parseSkillMetadata(canonicalPath, skillDirectory.sourcePath, 'skills', {
            calculateSize: false
          })
          const folderName = sanitizeFolderName(metadata.filename)
          const registered = installedByPath.get(canonicalPath)
          const folderConflict = installedByFolder.get(normalizeFolderKey(folderName))
          const status = registered ? 'registered' : folderConflict ? 'conflict' : 'available'

          candidates.set(canonicalPath, {
            id: createHash('sha256').update(canonicalPath).digest('hex'),
            name: metadata.name,
            description: metadata.description,
            filename: folderName,
            directoryPath: canonicalPath,
            placements: [placement],
            status,
            registeredSkillId: registered?.id
          })
        } catch (error) {
          logger.warn('Failed to inspect system skill; skipping', {
            sourceId: source.id,
            directoryPath: entryPath,
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
    }

    return Array.from(candidates.values()).sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Import a discovered system skill into the managed library. Agent enablement is a separate data mutation. */
  async importSystem(options: SkillImportSystemOptions): Promise<InstalledSkill> {
    const canonicalPath = await fs.promises.realpath(options.directoryPath)
    const candidates = await this.discoverSystem()
    const candidate = candidates.find((item) => item.directoryPath === canonicalPath)
    if (!candidate) {
      throw new Error(`Directory is not a discovered system skill: ${options.directoryPath}`)
    }
    if (candidate.status === 'conflict') {
      throw new Error(`A different skill already uses the folder name: ${candidate.filename}`)
    }
    if (candidate.registeredSkillId) {
      // A stale picker can still offer an already-imported origin as `available`: another view
      // may have imported it minutes earlier and saved managed edits. A bare `directoryPath`
      // must never silently replace those edits, so re-import requires explicit intent plus the
      // currently registered skill id. The pair is re-validated under the mutation lock inside
      // `resyncSystemSkillLocked` against fresh DB state.
      if (options.allowResync !== true || options.expectedSkillId !== candidate.registeredSkillId) {
        throw new Error(`System skill is already imported: ${candidate.filename}`)
      }
      // Re-importing the same origin refreshes the managed copy in place so the skill id and every
      // `agent_skill` row survive a source-folder change (no uninstall / fresh insert).
      const resynced = await this.resyncSystemSkill(
        candidate.registeredSkillId,
        canonicalPath,
        candidate.placements[0]?.sourceId ?? null,
        options.expectedSkillId
      )
      logger.info('System skill re-synced from local CLI', {
        skillId: resynced.id,
        folderName: resynced.folderName,
        directoryPath: canonicalPath
      })
      return resynced
    }
    if (options.expectedSkillId !== undefined) {
      throw new Error(`System skill is not registered: ${candidate.filename}`)
    }

    const installed = await this.installSkillDir(canonicalPath, 'system', pathToFileURL(canonicalPath).href, {
      namespace: candidate.placements[0]?.sourceId ?? null
    })

    logger.info('System skill installed from local CLI', {
      skillId: installed.id,
      folderName: installed.folderName,
      directoryPath: canonicalPath
    })
    return installed
  }

  /**
   * Re-read a system skill's source folder and replace the managed copy in place.
   * The skill id (and therefore every `agent_skill` row) is preserved; only files,
   * projected metadata and the install baseline change. An explicit user action, so
   * managed-copy edits are unconditionally replaced by the source folder.
   */
  private resyncSystemSkill(
    skillId: string,
    canonicalPath: string,
    namespace: string | null,
    expectedSkillId?: string
  ): Promise<InstalledSkill> {
    // Serialized like every other library mutation so reconcile can't observe a half-copied state.
    // The file mutation also runs under the path lock so editor writes fail stale instead of being
    // lost inside the replacement, matching `applyRemoteUpdate`.
    return this.mutationLock.runExclusive(() =>
      runPathMutationExclusive(() => this.resyncSystemSkillLocked(skillId, canonicalPath, namespace, expectedSkillId))
    )
  }

  private async resyncSystemSkillLocked(
    skillId: string,
    canonicalPath: string,
    namespace: string | null,
    expectedSkillId?: string
  ): Promise<InstalledSkill> {
    // Re-validate the explicit re-import intent under the mutation lock: `importSystem`
    // checked a possibly stale `discoverSystem` snapshot, so confirm the expected id still
    // matches the target before touching files or the DB.
    if (expectedSkillId !== undefined && expectedSkillId !== skillId) {
      throw new Error(`System skill re-import mismatch: ${skillId}`)
    }
    const skill = agentGlobalSkillService.getById(skillId)
    if (!skill) throw new Error(`Skill not found: ${skillId}`)
    if (skill.source !== 'system') {
      throw new Error(`Skill is not a system skill: ${skill.folderName}`)
    }
    // The caller resolved this path through `discoverSystem`, which already excluded the managed
    // library and mirror roots. Re-verify the persisted origin still points at the same directory
    // so a stale row cannot be hijacked into overwriting an unrelated folder.
    if (skill.sourceUrl) {
      try {
        const persistedPath = await fs.promises.realpath(fileURLToPath(skill.sourceUrl))
        if (persistedPath !== canonicalPath) {
          throw new Error(`System skill source changed: ${skill.folderName}`)
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('System skill source changed')) throw error
        throw new Error(`System skill source is unavailable: ${skill.folderName}`)
      }
    }
    // Fresh registration check under the lock: another view may have uninstalled or re-pointed
    // this origin after the pre-lock discovery. Refuse to overwrite an unrelated registration.
    const freshByOrigin = agentGlobalSkillService
      .list()
      .filter((entry) => entry.source === 'system' && entry.sourceUrl?.startsWith('file:'))
      .find((entry) => {
        try {
          return fileURLToPath(entry.sourceUrl!) === canonicalPath
        } catch {
          return false
        }
      })
    if (freshByOrigin && freshByOrigin.id !== skillId) {
      throw new Error(`System skill is already imported: ${freshByOrigin.folderName}`)
    }
    await this.assertLocalUpdateSourceInBounds(canonicalPath)

    // Snapshot the live source so metadata, the install baseline and the published files all come
    // from one immutable copy. Reading the live directory directly would let a concurrent external
    // sync change it between the hash and the install.
    const snapshot = await this.snapshotLocalSkillSource(canonicalPath)
    try {
      const metadata = await parseSkillMetadata(snapshot.snapshotDir, path.basename(canonicalPath), 'skills')
      const contentHash = await this.installer.computeContentHash(snapshot.snapshotDir)
      const destPath = this.getSkillStoragePath(skill.folderName)
      const prepared = await this.installer.prepareInstall(snapshot.snapshotDir, destPath, skill.contentHash)
      let databaseUpdated = false
      try {
        await this.linkMirror(skill.folderName, { throwOnError: true })
        const sourceUrl = pathToFileURL(canonicalPath).href
        application.get('DbService').withWriteTx((tx) => {
          agentGlobalSkillService.updateTx(tx, skillId, {
            name: metadata.name,
            description: metadata.description ?? null,
            author: metadata.author ?? null,
            version: metadata.version ?? null,
            tags: metadata.tags ?? [],
            contentHash,
            sourceUrl,
            namespace: namespace ?? skill.namespace
          })
        })
        databaseUpdated = true
        const updated = agentGlobalSkillService.getById(skillId)
        if (!updated) throw new Error(`Skill disappeared after re-sync: ${skillId}`)
        await prepared.commit()
        agentGlobalSkillService.notifySkillProjectionChange(skillId)
        return updated
      } catch (error) {
        const recoveryErrors: unknown[] = []
        await prepared.rollback().catch((recoveryError) => recoveryErrors.push(recoveryError))
        if (databaseUpdated) {
          try {
            application.get('DbService').withWriteTx((tx) => {
              agentGlobalSkillService.updateTx(tx, skillId, {
                name: skill.name,
                description: skill.description,
                author: skill.author,
                version: skill.version,
                tags: skill.sourceTags,
                contentHash: skill.contentHash,
                sourceUrl: skill.sourceUrl,
                namespace: skill.namespace
              })
            })
          } catch (recoveryError) {
            recoveryErrors.push(recoveryError)
          }
        }
        await this.linkMirror(skill.folderName, { throwOnError: true }).catch((recoveryError) =>
          recoveryErrors.push(recoveryError)
        )
        if (recoveryErrors.length > 0) {
          throw new AggregateError([error, ...recoveryErrors], `Failed to apply and restore system re-sync: ${skillId}`)
        }
        throw error
      }
    } finally {
      await safeRemoveDirectory(snapshot.tempDir)
    }
  }

  /**
   * Copy a live `file:` source into a caller-owned temp directory. Every hash, metadata read and
   * install then shares one immutable snapshot instead of re-reading a directory an external sync
   * may mutate mid-update.
   */
  private async snapshotLocalSkillSource(canonicalPath: string): Promise<{ snapshotDir: string; tempDir: string }> {
    // A concurrent `git pull` can add a helper after the copy enumerates the source but before
    // the descriptor is copied, leaving a new SKILL.md without its helper. Verifying the snapshot
    // hash against the live source and retrying turns that race into either a complete snapshot
    // or an abort that preserves the previous installation — never a partial publish.
    const maxAttempts = 3
    let lastError: unknown = null
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const tempDir = await createTempDir('skill-local-update-')
      try {
        // Keep the canonical basename inside the temp dir so `parseSkillMetadata`'s
        // folder-name fallback (used when frontmatter `name` is blank) still resolves
        // to the real source folder instead of a generic `source` directory.
        const baseName = path.basename(canonicalPath)
        const snapshotDir = path.join(tempDir, baseName && baseName !== '.' && baseName !== '..' ? baseName : 'source')
        // Strict: fail on a concurrent external deletion mid-capture instead of hashing and
        // installing an incomplete snapshot that would silently drop a helper file.
        await copyDirectoryRecursive(canonicalPath, snapshotDir, { strict: true })
        await this.normalizeSnapshotDescriptor(snapshotDir)
        const [snapshotHash, sourceHash] = await Promise.all([
          this.installer.computeDirectoryHash(snapshotDir),
          this.installer.computeDirectoryHash(canonicalPath)
        ])
        if (snapshotHash !== sourceHash) {
          lastError = new Error(
            `System skill source changed during snapshot (attempt ${attempt}/${maxAttempts}): ${canonicalPath}`
          )
          logger.warn('System skill source drifted during snapshot; retrying', {
            canonicalPath,
            attempt
          })
          await safeRemoveDirectory(tempDir)
          continue
        }
        return { snapshotDir, tempDir }
      } catch (error) {
        await safeRemoveDirectory(tempDir)
        // Strict-copy ENOENT (concurrent deletion) and drift both retry; anything else
        // (missing SKILL.md, permission, bounds) fails fast without consuming retries.
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT' && attempt < maxAttempts) {
          lastError = error
          logger.warn('System skill source vanished mid-snapshot; retrying', { canonicalPath, attempt })
          continue
        }
        throw error
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`System skill source changed during snapshot: ${canonicalPath}`)
  }

  /** Normalize a snapshot's descriptor to the SDK's `SKILL.md` casing before hashing/installing. */
  private async normalizeSnapshotDescriptor(snapshotDir: string): Promise<void> {
    const upper = path.join(snapshotDir, 'SKILL.md')
    const lower = path.join(snapshotDir, 'skill.md')
    try {
      await fs.promises.access(upper)
      return
    } catch {
      // No uppercase descriptor — fall through to the lowercase check.
    }
    try {
      await fs.promises.access(lower)
    } catch {
      return
    }
    try {
      await fs.promises.rename(lower, upper)
    } catch (error) {
      // A concurrent external sync already renamed or removed the descriptor; the
      // post-copy hash verification above will detect the drift and retry or abort.
      logger.warn('Failed to normalize snapshot descriptor casing', {
        snapshotDir,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  /** A local `file:` update source must be a real directory outside the managed roots. */
  private async assertLocalUpdateSourceInBounds(canonicalPath: string): Promise<void> {
    // Compare canonical-to-canonical so a symlinked managed/mirror root cannot be bypassed:
    // `canonicalPath` is already a realpath, so resolve both roots the same way (matching
    // `isManagedSkillTarget`'s discovery guard) instead of comparing against lexical paths.
    const [managedRoot, mirrorRoot] = await Promise.all(
      [application.getPath('feature.agents.skills'), this.getMirrorRoot()].map((root) =>
        fs.promises.realpath(root).catch(() => path.resolve(root))
      )
    )
    if (
      canonicalPath === managedRoot ||
      isPathInside(canonicalPath, managedRoot) ||
      canonicalPath === mirrorRoot ||
      isPathInside(canonicalPath, mirrorRoot)
    ) {
      throw new SkillRemoteUpdateError(
        skillErrorCodes.REMOTE_UNSUPPORTED,
        'System skill source must live outside the managed skill library'
      )
    }
    let stats: fs.Stats
    try {
      stats = await fs.promises.stat(canonicalPath)
    } catch {
      throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_UNSUPPORTED, 'System skill source is unavailable')
    }
    if (!stats.isDirectory()) {
      throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_UNSUPPORTED, 'System skill source is not a directory')
    }
  }

  /**
   * `listLocal` is only for user/project-owned workspace skills that already
   * live under `.claude/skills/` or `.agents/skills/`. Those entries can be real directories or
   * user-created symlinks to directories.
   *
   * Cherry-managed skills also appear as internal discovery copies and exported links.
   * Their source of truth remains `agent_global_skill` and `list({ agentId })`;
   * keep those projections out of this local-only list.
   */
  private async isLocalSkillDirectoryEntry(skillsDir: string, entry: fs.Dirent): Promise<boolean> {
    const entryPath = path.join(skillsDir, entry.name)
    if (entry.isDirectory()) return !(await this.isManagedSkillTarget(entryPath))
    if (!entry.isSymbolicLink()) return false

    try {
      const stats = await fs.promises.stat(entryPath)
      if (!stats.isDirectory()) return false
      if (await this.isManagedSkillTarget(entryPath)) return false
      return true
    } catch (error) {
      logger.warn('Failed to resolve local skill symlink; skipping', {
        skillsDir,
        entry: entry.name,
        error: error instanceof Error ? error.message : String(error)
      })
      return false
    }
  }

  /** Canonical skills and internal discovery copies remain subject to catalog enablement. */
  private async isManagedSkillTarget(entryPath: string): Promise<boolean> {
    try {
      const entryRealPath = await fs.promises.realpath(entryPath)
      const roots = await Promise.all(
        [application.getPath('feature.agents.skills'), this.getMirrorRoot()].map((root) =>
          fs.promises.realpath(root).catch(() => null)
        )
      )
      return roots.some((root) => root !== null && (entryRealPath === root || isPathInside(entryRealPath, root)))
    } catch {
      return false
    }
  }

  // ===========================================================================
  // Source-specific install flows
  // ===========================================================================

  // ===========================================================================
  // Core install logic
  // ===========================================================================

  private installSkillDir(
    skillDir: string,
    source: string,
    sourceUrl: string | null,
    provenance: { namespace?: string | null } = {}
  ): Promise<InstalledSkill> {
    // Serialize against reconcile / uninstall / builtin sync so a concurrent reconcile can't see
    // this install's transient `.bak` / half-copied state and then prune or mis-adopt the row.
    return this.mutationLock.runExclusive(() => this.installSkillDirLocked(skillDir, source, sourceUrl, provenance))
  }

  private async installSkillDirLocked(
    skillDir: string,
    source: string,
    sourceUrl: string | null,
    provenance: { namespace?: string | null } = {}
  ): Promise<InstalledSkill> {
    const metadata = await parseSkillMetadata(skillDir, path.basename(skillDir), 'skills')

    const skillsRoot = path.resolve(application.getPath('feature.agents.skills'))
    const sourceParent = path.resolve(path.dirname(skillDir))
    const resolvedSkillsRoot =
      source === 'local' && sourceParent !== skillsRoot
        ? await fs.promises.realpath(skillsRoot).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return skillsRoot
            throw error
          })
        : skillsRoot
    const isInPlace = sourceParent === resolvedSkillsRoot
    const folderName = isInPlace ? path.basename(skillDir) : sanitizeFolderName(metadata.filename)

    const existing = this.findCatalogSkillCaseInsensitive(folderName)
    const reimportingLocal =
      source === 'local' && isInPlace && existing?.source === 'local' && existing.folderName === folderName
    if (existing) {
      // Only the same source + exact origin may replace a folder. The narrow legacy skills.sh path
      // upgrades a prior repo-root URL after an explicit reinstall resolves the same folder.
      const sameOrigin =
        existing.source === source &&
        ((existing.sourceUrl ?? null) === (sourceUrl ?? null) ||
          this.isLegacySkillsShReinstall(existing, sourceUrl, folderName))
      if (!sameOrigin && !reimportingLocal) {
        throw new Error(
          `Folder name "${folderName}" is already used by a ${existing.source} skill; ` +
            `refusing to overwrite it with a ${source} install.`
        )
      }
      // System origins never silently replace through the first-import path: a stale picker can
      // race another view's import and turn an `available` click into an unconfirmed overwrite of
      // managed edits. Require the explicit re-import flow (`importSystem` with allowResync +
      // expectedSkillId), which validates under the mutation lock and preserves the skill id.
      if (source === 'system') {
        throw new Error(`System skill is already imported: ${existing.folderName}`)
      }
    }

    const storageEntry = await this.findStorageFolderCaseInsensitive(folderName)
    if (!existing && storageEntry) {
      throw new Error(
        `Folder name "${folderName}" conflicts with an existing library directory "${storageEntry}"; ` +
          'reconcile or remove that directory before installing.'
      )
    }
    if (existing && storageEntry && storageEntry !== existing.folderName) {
      throw new Error(
        `Catalog folder "${existing.folderName}" conflicts with library directory "${storageEntry}" by case; ` +
          'reconcile the library before installing.'
      )
    }

    const contentHash = await this.installer.computeContentHash(skillDir)
    const destFolderName = existing?.folderName ?? folderName
    const destPath = isInPlace && destFolderName === folderName ? skillDir : this.getSkillStoragePath(destFolderName)

    await fs.promises.mkdir(path.dirname(destPath), { recursive: true })
    await this.installer.install(skillDir, destPath)

    const tags = metadata.tags ?? []

    if (existing) {
      // Update metadata in-place to preserve the skill ID and its agent_skills rows.
      application.get('DbService').withWriteTx((tx) => {
        agentGlobalSkillService.updateTx(tx, existing.id, {
          name: metadata.name,
          description: metadata.description ?? null,
          author: metadata.author ?? null,
          version: metadata.version ?? null,
          tags,
          contentHash,
          ...(source === 'marketplace' ? { sourceUrl } : {}),
          ...(source === 'system' ? { sourceUrl, namespace: provenance.namespace ?? null } : {})
        })
      })
      await this.linkMirror(destFolderName, { throwOnError: true })
      const updated = agentGlobalSkillService.getById(existing.id)!
      logger.info('Skill updated', { id: existing.id, name: metadata.name, folderName: destFolderName, source })
      return updated
    }

    const isBuiltin = source === 'builtin'

    let inserted: InstalledSkill | undefined
    try {
      application.get('DbService').withWriteTx((tx) => {
        const insertedRow = agentGlobalSkillService.insertTx(tx, {
          name: metadata.name,
          description: metadata.description ?? null,
          folderName: destFolderName,
          source,
          sourceUrl,
          namespace: provenance.namespace ?? null,
          author: metadata.author ?? null,
          version: metadata.version ?? null,
          tags,
          contentHash
        })
        inserted = agentGlobalSkillService.getById(insertedRow.id) ?? undefined
      })
    } catch (error) {
      try {
        await this.installer.uninstall(destPath)
      } catch (cleanupError) {
        logger.error('Failed to clean up skill files after DB insert failure', {
          folderName,
          destPath,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
        })
      }
      throw error
    }
    if (!inserted) {
      await this.installer.uninstall(destPath)
      throw new Error(`Failed to insert skill: ${metadata.name}`)
    }

    await this.linkMirror(destFolderName, { throwOnError: true })
    if (isBuiltin) {
      this.enableForAllAgents(inserted.id)
    }

    logger.info('Skill installed', { id: inserted.id, name: metadata.name, folderName: destFolderName, source })
    return inserted
  }

  // ===========================================================================
  // Path helpers
  // ===========================================================================

  private getSkillStoragePath(folderName: string): string {
    return path.join(application.getPath('feature.agents.skills'), folderName)
  }

  // ===========================================================================
  // Claude config-dir mirror
  //
  // The Claude Agent SDK discovers skill files from CLAUDE_CONFIG_DIR/skills
  // (`feature.agents.claude.skills` = <userData>/Data/Agents/.claude/skills).
  // We keep that directory as a mirror of the owned `Data/Skills` library,
  // maintained at install / uninstall / startup reconcile — NOT per session.
  // The SDK's `Options.skills` is only a name whitelist, so the files must
  // physically live here for a whitelisted name to load.
  // ===========================================================================

  private getMirrorRoot(): string {
    return application.getPath('feature.agents.claude.skills')
  }

  private getMirrorPath(folderName: string): string {
    return path.join(this.getMirrorRoot(), folderName)
  }

  private async ensureSkillPluginManifest(): Promise<void> {
    const manifestDirectory = path.join(this.getSkillPluginDirectory(), '.claude-plugin')
    await fs.promises.mkdir(manifestDirectory, { recursive: true })
    await fs.promises.writeFile(path.join(manifestDirectory, 'plugin.json'), SKILLS_PLUGIN_MANIFEST, 'utf-8')
  }

  /** Mirror `Data/Skills/<folderName>` into CLAUDE_CONFIG_DIR/skills. Idempotent. */
  async linkMirror(folderName: string, options: { throwOnError?: boolean } = {}): Promise<boolean> {
    if (!(await this.linkClaudeMirror(folderName, options))) return false
    const skill = agentGlobalSkillService.getByFolderName(folderName)
    if (!skill) return true
    try {
      await this.setExportEnabled(folderName, skill.mirrorEnabled)
    } catch (error) {
      logger.warn('Failed to synchronize external skill export', { folderName, error })
      if (options.throwOnError) throw error
      return false
    }
    return true
  }

  private async linkClaudeMirror(folderName: string, options: { throwOnError?: boolean }): Promise<boolean> {
    const sourceDir = this.getSkillStoragePath(folderName)
    const rootDir = path.resolve(this.getMirrorRoot())
    const targetDir = path.resolve(rootDir, folderName)
    const relativeTarget = path.relative(rootDir, targetDir)
    if (!relativeTarget || relativeTarget.startsWith('..') || path.isAbsolute(relativeTarget)) {
      logger.warn('Refusing to mirror skill outside Claude config root', { folderName, targetDir })
      return false
    }

    let catalogSkill: InstalledSkill | null
    try {
      catalogSkill = this.findCatalogSkillCaseInsensitive(folderName)
    } catch (error) {
      await this.unlinkMirror(folderName)
      logger.warn('Refusing to mirror a case-ambiguous catalog skill', {
        folderName,
        error: error instanceof Error ? error.message : String(error)
      })
      return false
    }

    // Accept either casing so a lowercase-only skill still mirrors (reconcile normalizes to
    // SKILL.md, but install paths may not have run yet) — otherwise it would be in the catalog
    // but absent from the mirror the SDK loads.
    const descriptor = await this.readSkillMdState(sourceDir)
    if (descriptor.status !== 'found') {
      await this.unlinkMirror(folderName)
      logger.warn('Skill source descriptor unavailable; removed mirror', {
        folderName,
        sourceDir,
        status: descriptor.status
      })
      return false
    }

    const builtinSkill = catalogSkill?.source === 'builtin' ? catalogSkill : null
    const isBuiltin = builtinSkill !== null
    if (builtinSkill) {
      try {
        const actualHash = await this.computeBuiltinDirectoryHash(sourceDir)
        if (actualHash !== builtinSkill.contentHash) {
          await this.unlinkMirror(folderName)
          logger.warn('Refusing to mirror modified built-in skill content', { folderName })
          return false
        }
      } catch (error) {
        await this.unlinkMirror(folderName)
        logger.warn('Failed to verify built-in skill content; removed mirror', {
          folderName,
          error: error instanceof Error ? error.message : String(error)
        })
        return false
      }
    }

    try {
      await fs.promises.mkdir(rootDir, { recursive: true })

      // Builtins are copied even on POSIX. A symlink would expose direct writes to the canonical
      // authoring root immediately to every other agent before reconcile can reject the change.
      if (!isWin && !isBuiltin) {
        const stat = await fs.promises.lstat(targetDir).catch(() => null)
        if (stat?.isSymbolicLink()) {
          const [targetRealPath, sourceRealPath] = await Promise.all([
            fs.promises.realpath(targetDir).catch(() => null),
            fs.promises.realpath(sourceDir)
          ])
          if (targetRealPath === sourceRealPath) return true
        }
      }

      await fs.promises.rm(targetDir, { recursive: true, force: true })
      if (isWin || isBuiltin) {
        // Windows avoids symlink/junction privilege quirks; builtins use a verified copy so
        // out-of-band writes to the authoring root cannot change another agent's loaded instructions.
        await fs.promises.cp(sourceDir, targetDir, { recursive: true, force: true })
      } else {
        await fs.promises.symlink(sourceDir, targetDir, 'dir')
      }
    } catch (error) {
      logger.warn('Failed to mirror skill to Claude config', { folderName, sourceDir, targetDir, error })
      if (options.throwOnError) throw error
      return false
    }
    return true
  }

  /** Remove the CLAUDE_CONFIG_DIR/skills mirror entry for a skill. */
  async unlinkMirror(folderName: string): Promise<boolean> {
    const targetDir = this.getMirrorPath(folderName)
    const results = await Promise.allSettled([
      fs.promises.rm(targetDir, { recursive: true, force: true }),
      this.setExportEnabled(folderName, false)
    ])
    const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
    if (errors.length) logger.warn('Failed to remove skill mirrors', { folderName, targetDir, errors })
    return errors.length === 0
  }

  private async setExportEnabled(folderName: string, enabled: boolean): Promise<void> {
    const appEnabled = application.get('PreferenceService').get('agent.skills.external_export.enabled') !== false
    const skill = enabled && appEnabled ? agentGlobalSkillService.getByFolderName(folderName) : null
    const shouldExport = enabled && appEnabled && skill !== null && isSkillExternallyExportable(skill)
    const root = path.resolve(application.getPath('external.agents.skills'))
    const target = path.resolve(root, folderName)
    if (!isPathInside(target, root) || target === root) throw new Error(`Invalid skill export: ${folderName}`)
    const source = path.resolve(this.getMirrorPath(folderName))
    let stat: fs.Stats | undefined
    try {
      stat = await fs.promises.lstat(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (stat) {
      const owned =
        stat.isSymbolicLink() && path.resolve(path.dirname(target), await fs.promises.readlink(target)) === source
      if (!owned) {
        if (shouldExport) {
          // A system skill imported from `~/.agents/skills/<folder>` occupies its own export
          // destination. Overwriting it would delete the user-owned source; refreshing must
          // preserve the source and only update the managed copy plus the internal mirror.
          if (skill?.source === 'system' && skill.sourceUrl && (await this.isSelfExportTarget(skill, target))) {
            logger.info('Skipping external export occupied by the skill source itself', {
              folderName,
              target
            })
            return
          }
          throw new Error(`Skill export conflicts with an existing user entry: ${target}`)
        }
        return
      }
      if (!shouldExport) await fs.promises.unlink(target)
      return
    }
    if (shouldExport) {
      await fs.promises.mkdir(root, { recursive: true })
      await fs.promises.symlink(source, target, isWin ? 'junction' : 'dir')
    }
  }

  /** Whether an external export destination is occupied by the skill's own `file:` source. */
  private async isSelfExportTarget(
    skill: Pick<InstalledSkill, 'source' | 'sourceUrl'>,
    exportTarget: string
  ): Promise<boolean> {
    if (skill.source !== 'system' || !skill.sourceUrl) return false
    let sourcePath: string
    try {
      sourcePath = fileURLToPath(skill.sourceUrl)
    } catch {
      return false
    }
    try {
      const [canonicalSource, canonicalTarget] = await Promise.all([
        fs.promises.realpath(sourcePath),
        fs.promises.realpath(exportTarget)
      ])
      return canonicalSource === canonicalTarget
    } catch {
      // The source or the occupying entry vanished mid-check: fail closed and let the
      // caller surface the export conflict rather than silently skipping it.
      return false
    }
  }

  private async pruneExternalExports(): Promise<void> {
    const root = path.resolve(application.getPath('external.agents.skills'))
    let entries: string[]
    try {
      entries = await fs.promises.readdir(root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const failures: unknown[] = []
    for (const name of entries) {
      const target = path.join(root, name)
      try {
        const stat = await fs.promises.lstat(target)
        if (
          stat.isSymbolicLink() &&
          path.resolve(path.dirname(target), await fs.promises.readlink(target)) ===
            path.resolve(this.getMirrorRoot(), name)
        ) {
          await fs.promises.unlink(target)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(error)
      }
    }
    if (failures.length)
      throw new AggregateError(
        failures,
        `Failed to prune ${failures.length} external skill exports: ${String(failures[0])}`
      )
  }

  /** Project the export directory to match the current preference + per-skill choices. */
  async syncExternalExports(): Promise<void> {
    await this.mutationLock.runExclusive(async () => {
      const enabled = application.get('PreferenceService').get('agent.skills.external_export.enabled') !== false
      const skills = agentGlobalSkillService.listAll()
      const failures: unknown[] = []
      for (const skill of skills) {
        try {
          if (enabled) {
            if (!(await this.linkMirror(skill.folderName, { throwOnError: true })))
              throw new Error(`Failed to mirror skill: ${skill.folderName}`)
          } else {
            await this.setExportEnabled(skill.folderName, false)
          }
        } catch (error) {
          failures.push(error)
        }
      }
      if (!enabled) {
        try {
          await this.pruneExternalExports()
        } catch (error) {
          failures.push(...(error instanceof AggregateError ? error.errors : [error]))
        }
      }
      if (failures.length)
        throw new AggregateError(
          failures,
          `Failed to sync ${failures.length} external skill exports: ${String(failures[0])}`
        )
    })
  }

  /**
   * Toggle whether a skill is projected into the ~/.agents/skills mirror and apply the
   * change to the filesystem immediately. Filesystem first, persist second: a failed
   * projection throws with the database untouched, and a failed database write rolls
   * the projection back, reporting any restoration failure.
   */
  async setMirrorEnabled(skillId: string, mirrorEnabled: boolean): Promise<InstalledSkill | null> {
    return this.mutationLock.runExclusive(async () => {
      const skill = agentGlobalSkillService.getById(skillId)
      if (!skill) return null

      if (mirrorEnabled) {
        if (!(await this.linkClaudeMirror(skill.folderName, {}))) {
          throw new Error(`Failed to create the ~/.agents/skills mirror for skill: ${skill.folderName}`)
        }
      }
      await this.setExportEnabled(skill.folderName, mirrorEnabled)

      try {
        const updated = agentGlobalSkillService.updateMirrorEnabled(skillId, mirrorEnabled)
        if (!updated) throw new Error(`Failed to persist mirror toggle for skill: ${skill.folderName}`)
        return updated
      } catch (error) {
        try {
          await this.setExportEnabled(skill.folderName, skill.mirrorEnabled)
        } catch (recoveryError) {
          throw new AggregateError([error, recoveryError], `Failed to restore skill export: ${skill.folderName}`)
        }
        throw error
      }
    })
  }

  /**
   * Reconcile the managed skill library (Data/Skills) with the DB catalog and the
   * CLAUDE_CONFIG_DIR/skills mirror. The filesystem is the source of truth for
   * user-authored skills; builtins remain owned by the bundled source and are never
   * reclassified from direct filesystem writes. Agents write new skills directly to the
   * managed library exposed by CHERRY_STUDIO_SKILLS_DIR; reconcile projects that library
   * into the catalog and the read-only Claude config mirror.
   *
   * 1. library → DB: adopt newly-present library skills, refresh changed ones, and
   *    prune non-builtin rows whose files have vanished. Pruning is gated on a
   *    successful library scan so a transient read error can't wipe the catalog.
   * 2. DB → mirror: heal every trusted catalog mirror entry and drop managed orphans.
   *
   * Idempotent. Mutations never happen at session build, so concurrent session
   * builds only read these directories.
   */
  async reconcileSkills(): Promise<void> {
    // Single-flight: reconcile-on-open can fire from several UI entry points at once — dedupe
    // them onto one run instead of stampeding the filesystem and DB.
    if (this.reconcileInFlight) return this.reconcileInFlight
    // Under the mutation lock so reconcile can't interleave with install / uninstall / builtin
    // sync (which would let it read a stale snapshot and prune a just-installed row).
    this.reconcileInFlight = this.mutationLock
      .runExclusive(async () => {
        const storageRoot = application.getPath('feature.agents.skills')
        if (this.pendingPreparedPluginSyncs === 0) {
          // Crash-aware recovery keeps whichever complete tree matches the persisted baseline:
          // a new tree matching a new baseline completes the publish, an old backup matching
          // an old baseline rolls back. The generic sweep below only handles orphaned markers
          // without a catalog row.
          let knownFolderNames = new Set<string>()
          try {
            const all = agentGlobalSkillService.listAll()
            knownFolderNames = new Set(all.map((entry) => entry.folderName))
            for (const entry of all) {
              try {
                await this.installer.recoverInterruptedInstallWithBaseline(
                  this.getSkillStoragePath(entry.folderName),
                  entry.contentHash
                )
              } catch (error) {
                logger.warn('Failed baseline-aware skill recovery; falling back to default', {
                  folderName: entry.folderName,
                  error: error instanceof Error ? error.message : String(error)
                })
                try {
                  await this.installer.recoverInterruptedInstall(this.getSkillStoragePath(entry.folderName))
                } catch {
                  // Best-effort: reconcile below will surface unreadable states.
                }
              }
            }
          } catch (error) {
            logger.warn('Failed to enumerate skills for baseline-aware recovery', {
              error: error instanceof Error ? error.message : String(error)
            })
          }
          // Skip catalogued folders here: baseline-aware recovery already decided whether
          // their `.bak` is obsolete (keep the baseline-matching replacement for retry)
          // or restorable. Letting the generic sweep reprocess them would restore an
          // obsolete backup over a good replacement when staging failed.
          await this.installer.recoverInterruptedInstalls(storageRoot, { skipFolderNames: knownFolderNames })
        }
        try {
          await this.ensureSkillPluginManifest()
        } catch (error) {
          logger.warn('Failed to prepare external CLI skill plugin bridge', { error })
        }
        await this.reconcileLibraryToDb()
        await this.reconcileMirror()
      })
      .finally(() => {
        this.reconcileInFlight = null
      })
    return this.reconcileInFlight
  }

  async reconcileSkill(skillId: string): Promise<void> {
    await this.mutationLock.runExclusive(() => this.reconcileSkillLocked(skillId))
  }

  private async reconcileSkillLocked(skillId: string): Promise<void> {
    const skill = agentGlobalSkillService.getById(skillId)
    if (!skill) throw new Error(`Skill not found: ${skillId}`)
    if (skill.source === 'builtin') throw new Error(`Built-in Skill is read-only: ${skill.folderName}`)

    const skillDir = this.getSkillStoragePath(skill.folderName)
    let stats: fs.Stats
    try {
      stats = await fs.promises.lstat(skillDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      agentGlobalSkillService.deleteById(skillId)
      await this.unlinkMirror(skill.folderName)
      agentGlobalSkillService.notifySkillMembershipChange(skillId)
      logger.info('Pruned missing Skill during scoped reconcile', { skillId, folderName: skill.folderName })
      return
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(`Managed Skill path is not a directory: ${skill.folderName}`)
    }

    await this.normalizeSkillMdCasing(skillDir)
    const descriptor = await this.readSkillMdState(skillDir)
    if (descriptor.status !== 'found') {
      await this.unlinkMirror(skill.folderName)
      throw new Error(`Skill descriptor is ${descriptor.status}: ${skill.folderName}`)
    }

    let metadata: Awaited<ReturnType<typeof parseSkillMetadata>>
    try {
      metadata = await parseSkillMetadata(skillDir, skill.folderName, 'skills')
    } catch (error) {
      await this.unlinkMirror(skill.folderName)
      throw error
    }

    await this.linkMirror(skill.folderName, { throwOnError: true })
    if (this.hasMetadataChanges(skill, metadata)) {
      agentGlobalSkillService.update(skillId, {
        name: metadata.name,
        description: metadata.description ?? null,
        author: metadata.author ?? null,
        version: metadata.version ?? null,
        tags: metadata.tags ?? []
      })
      agentGlobalSkillService.notifySkillProjectionChange(skillId)
    }
    logger.info('Scoped Skill reconcile completed', { skillId, folderName: skill.folderName })
  }

  async checkRemoteUpdate(skillId: string): Promise<SkillRemoteUpdateCheck> {
    const skill = agentGlobalSkillService.getById(skillId)
    if (!skill) throw new Error(`Skill not found: ${skillId}`)
    if (skill.source !== 'marketplace' && skill.source !== 'system') {
      return { state: 'unsupported', reason: 'not_remote' }
    }
    if (!this.hasSupportedSkillUpdateProvenance(skill)) {
      return { state: 'unsupported', reason: 'missing_provenance' }
    }

    const fetched = await this.fetchUpdateSource(skill)
    try {
      const [currentHash, remoteHash, metadata] = await Promise.all([
        this.installer.computeContentHash(this.getSkillStoragePath(skill.folderName)),
        this.installer.computeContentHash(fetched.skillDir),
        parseSkillMetadata(fetched.skillDir, skill.folderName, 'skills')
      ])
      if (this.isLegacyContentBaseline(skill.contentHash)) {
        // A `directory-sha256:` baseline never equals a `directory-sha256-v2:` hash,
        // so without a baseline-format comparison an unchanged upstream source plus a
        // managed edit would incorrectly report `available` and allow a destructive
        // overwrite of the edit with the original upstream files. Compare the source
        // in the baseline's format first: unchanged source + edited managed tree is
        // `up_to_date` with `localChanges`, matching the pre-migration behavior.
        // Untouched managed trees fall through to the v2 path below so a mode-only
        // source change is still offered as a clean update.
        try {
          const [remoteLegacyHash, legacyCurrentHash] = await Promise.all([
            this.installer.computeLegacyContentHash(fetched.skillDir),
            this.installer.computeLegacyContentHash(this.getSkillStoragePath(skill.folderName))
          ])
          if (remoteLegacyHash === skill.contentHash && legacyCurrentHash !== skill.contentHash) {
            // Casing-only rename (e.g., reconcile `skill.md` → `SKILL.md` while the source
            // stays lowercase) leaves legacy digests differing while v2 digests agree. Don't
            // return early here; fall through to the v2 healing path below so the stale
            // baseline heals instead of reporting a false overwrite prompt.
            if (remoteHash === currentHash) {
              // fall through to healing
            } else {
              // The legacy fingerprint is mode-blind, so a source-only executable-bit change
              // is invisible to `remoteLegacyHash === baseline` when the managed tree is also
              // edited. Compare executable bits directly: any same-path mode difference means
              // the source may have changed modes, so fall through to `available` with
              // `localChanges:true` (explicit overwrite still required) instead of hiding the
              // update as `up_to_date`.
              const hasModeDifference = await this.hasSourceModeDifferences(
                fetched.skillDir,
                this.getSkillStoragePath(skill.folderName)
              )
              if (!hasModeDifference) {
                return { state: 'up_to_date', localChanges: true, remoteVersion: metadata.version ?? null }
              }
            }
          }
        } catch (error) {
          logger.warn('Failed to compare legacy skill baseline for update check', {
            skillId,
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
      if (remoteHash === skill.contentHash) {
        const localChanges = currentHash !== skill.contentHash
        return { state: 'up_to_date', localChanges, remoteVersion: metadata.version ?? null }
      }
      if (remoteHash === currentHash) {
        // The managed tree matches its source but the persisted baseline is stale: a
        // pre-existing lowercase descriptor or a pre-executability baseline hashes
        // differently even though no user edited anything. Healing here turns a
        // one-time format migration into `up_to_date` instead of a false overwrite
        // prompt; the next real source change then reports clean `localChanges`.
        // Heal under the mutation lock with a fresh revalidation so a concurrent
        // Apply that published replacement files but has not yet committed (or that
        // will roll back) cannot have its replacement hash persisted by this Check.
        try {
          await this.mutationLock.runExclusive(async () => {
            const fresh = agentGlobalSkillService.getById(skillId)
            if (!fresh || fresh.contentHash !== skill.contentHash) return
            const freshCurrentHash = await this.installer.computeContentHash(this.getSkillStoragePath(fresh.folderName))
            if (freshCurrentHash !== remoteHash) return
            agentGlobalSkillService.update(skillId, { contentHash: remoteHash })
          })
        } catch (error) {
          logger.warn('Failed to heal skill baseline after format migration', {
            skillId,
            error: error instanceof Error ? error.message : String(error)
          })
        }
        return { state: 'up_to_date', localChanges: false, remoteVersion: metadata.version ?? null }
      }
      const localChanges = await this.hasManagedLocalChanges(skill.folderName, currentHash, skill.contentHash)
      return {
        state: 'available',
        localChanges,
        remoteVersion: metadata.version ?? null,
        revision: this.createRemoteRevision({
          skillId,
          sourceUrl: skill.sourceUrl!,
          baselineHash: skill.contentHash,
          currentHash,
          remoteHash
        })
      }
    } finally {
      if (fetched.tempDir) await safeRemoveDirectory(fetched.tempDir)
    }
  }

  /**
   * A pre-migration install baseline uses the unversioned `directory-sha256:` prefix.
   * The versioned `directory-sha256-v2:` prefix starts with the same characters, so
   * the v2 exclusion must be checked explicitly; otherwise every new baseline would
   * also look legacy and take the one-time migration fallback.
   */
  private isLegacyContentBaseline(baselineHash: string): boolean {
    return (
      baselineHash.startsWith(SKILL_DIRECTORY_CONTENT_HASH_PREFIX) &&
      !baselineHash.startsWith(SKILL_DIRECTORY_CONTENT_HASH_PREFIX_V2)
    )
  }

  /**
   * Detect executable-bit differences hidden by a mode-blind legacy baseline. The old
   * `directory-sha256:` fingerprint ignores POSIX modes, so a source-only `chmod` is
   * invisible to the legacy comparison when the managed tree is also edited. Walk both
   * trees and compare `mode & 0o111` for the same canonical relative paths (top-level
   * `skill.md`/`SKILL.md` canonicalized like the v2 hash). Any same-path difference
   * means the source may have changed modes and the update must stay `available` with
   * explicit overwrite protection instead of hiding as `up_to_date`. Best-effort: on
   * read errors return false to preserve the previous `up_to_date` behavior. Windows
   * modes are not meaningful, so always return false there.
   */
  private async hasSourceModeDifferences(sourceDir: string, managedDir: string): Promise<boolean> {
    if (isWin) return false
    try {
      const [sourceModes, managedModes] = await Promise.all([
        this.collectExecBits(sourceDir),
        this.collectExecBits(managedDir)
      ])
      for (const [relativePath, execBits] of sourceModes) {
        const managedBits = managedModes.get(relativePath)
        if (managedBits !== undefined && managedBits !== execBits) return true
      }
      return false
    } catch (error) {
      logger.warn('Failed to compare skill executable bits for legacy baseline', {
        sourceDir,
        managedDir,
        error: error instanceof Error ? error.message : String(error)
      })
      return false
    }
  }

  private async collectExecBits(root: string): Promise<Map<string, number>> {
    const result = new Map<string, number>()
    const walk = async (directory: string, relativeDirectory: string): Promise<void> => {
      const entries = await fs.promises.readdir(directory, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name)
        const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
        const stats = await fs.promises.lstat(fullPath)
        if (stats.isSymbolicLink()) continue
        if (stats.isDirectory()) {
          await walk(fullPath, relativePath)
        } else if (stats.isFile()) {
          const canonicalPath =
            relativeDirectory === '' && entry.name.toLowerCase() === 'skill.md' ? 'SKILL.md' : relativePath
          result.set(canonicalPath, stats.mode & 0o111)
        }
      }
    }
    await walk(root, '')
    return result
  }

  /**
   * Decide whether the managed tree is truly edited. A pre-executability baseline
   * (no mode bits, raw sort, on-disk descriptor casing) differs from the current
   * fingerprint even when the user changed nothing, so an untouched legacy install
   * with a pending upstream update would otherwise report a false `localChanges`
   * and require an explicit overwrite. Consulting the legacy fingerprint turns that
   * one-time format migration into a clean update; after the update the baseline
   * is the new `directory-sha256-v2:` format and later mode edits are protected
   * again. The versioned prefix keeps the two cases distinct: a legacy `directory-sha256:`
   * baseline can match the legacy fingerprint, while a new `directory-sha256-v2:`
   * baseline never equals a legacy fingerprint (different prefix) so a managed
   * mode-only edit stays dirty. A managed mode-only edit on a legacy baseline is
   * indistinguishable from untouched (the old format ignored modes) and is treated
   * as clean for this single migration.
   */
  private async hasManagedLocalChanges(
    folderName: string,
    currentHash: string,
    baselineHash: string
  ): Promise<boolean> {
    if (currentHash === baselineHash) return false
    // Only legacy (`directory-sha256:` without the `-v2` suffix) baselines qualify
    // for the migration fallback. New (`directory-sha256-v2:`) baselines already
    // include modes, so any fingerprint difference is a real local edit. Note the
    // v2 prefix starts with the legacy prefix, so the v2 check must come first.
    if (!this.isLegacyContentBaseline(baselineHash)) return true
    try {
      const legacyCurrentHash = await this.installer.computeLegacyContentHash(this.getSkillStoragePath(folderName))
      if (legacyCurrentHash === baselineHash) return false
    } catch (error) {
      logger.warn('Failed to compute legacy skill baseline for local-change check', {
        folderName,
        error: error instanceof Error ? error.message : String(error)
      })
    }
    return true
  }

  async applyRemoteUpdate(options: {
    skillId: string
    revision: string
    overwriteLocalChanges: boolean
  }): Promise<InstalledSkill> {
    const skill = agentGlobalSkillService.getById(options.skillId)
    if (!skill) throw new Error(`Skill not found: ${options.skillId}`)
    if (!this.hasSupportedSkillUpdateProvenance(skill)) {
      throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_UNSUPPORTED, 'Skill has no supported remote source')
    }

    const fetched = await this.fetchUpdateSource(skill)
    try {
      const [remoteHash, metadata] = await Promise.all([
        this.installer.computeContentHash(fetched.skillDir),
        parseSkillMetadata(fetched.skillDir, skill.folderName, 'skills')
      ])
      // Baseline-format source hash for legacy installs: a `directory-sha256:` baseline
      // never equals a v2 hash, so Apply must also compare in the baseline's format.
      // Otherwise a stale `available` revision (upstream unchanged + managed edit) could
      // still wipe the edit even with explicit overwrite.
      const initialIsLegacyBaseline = this.isLegacyContentBaseline(skill.contentHash)
      const remoteLegacyHash = initialIsLegacyBaseline
        ? await this.installer.computeLegacyContentHash(fetched.skillDir)
        : null

      return await this.mutationLock.runExclusive(() =>
        runPathMutationExclusive(async () => {
          const currentSkill = agentGlobalSkillService.getById(options.skillId)
          if (
            !currentSkill ||
            !this.hasSupportedSkillUpdateProvenance(currentSkill) ||
            currentSkill.sourceUrl !== skill.sourceUrl ||
            currentSkill.contentHash !== skill.contentHash
          ) {
            throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update provenance changed')
          }

          const destination = this.getSkillStoragePath(currentSkill.folderName)
          const currentHash = await this.installer.computeContentHash(destination)
          const revision = this.createRemoteRevision({
            skillId: options.skillId,
            sourceUrl: currentSkill.sourceUrl!,
            baselineHash: currentSkill.contentHash,
            currentHash,
            remoteHash
          })
          if (revision !== options.revision || remoteHash === currentSkill.contentHash) {
            throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
          }
          if (
            remoteLegacyHash !== null &&
            remoteLegacyHash === currentSkill.contentHash &&
            this.isLegacyContentBaseline(currentSkill.contentHash)
          ) {
            const legacyCurrentHash = await this.installer.computeLegacyContentHash(destination)
            if (legacyCurrentHash !== currentSkill.contentHash) {
              // Mirror the Check logic: a casing-only rename leaves v2 digests agreeing while
              // legacy digests differ — don't treat that as stale. A source-only mode change is
              // invisible to the legacy fingerprint but visible as executable-bit differences:
              // don't hide it as stale either; let the explicit-overwrite guard below protect
              // the managed edit while still offering the permission-only update.
              if (remoteHash !== currentHash) {
                const hasModeDifference = await this.hasSourceModeDifferences(fetched.skillDir, destination)
                if (!hasModeDifference) {
                  throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
                }
              }
            }
          }

          const hasLocalChanges = await this.hasManagedLocalChanges(
            currentSkill.folderName,
            currentHash,
            currentSkill.contentHash
          )
          if (hasLocalChanges && !options.overwriteLocalChanges) {
            throw new SkillRemoteUpdateError(
              skillErrorCodes.REMOTE_LOCAL_CHANGES,
              'Skill has local changes that require explicit overwrite'
            )
          }

          const prepared = await this.installer.prepareInstall(fetched.skillDir, destination, currentSkill.contentHash)
          let databaseUpdated = false
          try {
            await this.linkMirror(currentSkill.folderName, { throwOnError: true })
            application.get('DbService').withWriteTx((tx) => {
              agentGlobalSkillService.updateTx(tx, options.skillId, {
                name: metadata.name,
                description: metadata.description ?? null,
                author: metadata.author ?? null,
                version: metadata.version ?? null,
                tags: metadata.tags ?? [],
                sourceUrl: fetched.sourceUrl,
                contentHash: remoteHash
              })
            })
            databaseUpdated = true
            const updated = agentGlobalSkillService.getById(options.skillId)
            if (!updated) throw new Error(`Skill disappeared after remote update: ${options.skillId}`)
            await prepared.commit()

            agentGlobalSkillService.notifySkillProjectionChange(options.skillId)
            logger.info('Remote Skill update applied', {
              skillId: options.skillId,
              folderName: currentSkill.folderName,
              overwriteLocalChanges: options.overwriteLocalChanges
            })
            return updated
          } catch (error) {
            const recoveryErrors: unknown[] = []
            await prepared.rollback().catch((recoveryError) => recoveryErrors.push(recoveryError))
            if (databaseUpdated) {
              try {
                application.get('DbService').withWriteTx((tx) => {
                  agentGlobalSkillService.updateTx(tx, options.skillId, {
                    name: currentSkill.name,
                    description: currentSkill.description,
                    author: currentSkill.author,
                    version: currentSkill.version,
                    tags: currentSkill.sourceTags,
                    sourceUrl: currentSkill.sourceUrl,
                    contentHash: currentSkill.contentHash
                  })
                })
              } catch (recoveryError) {
                recoveryErrors.push(recoveryError)
              }
            }
            await this.linkMirror(currentSkill.folderName, { throwOnError: true }).catch((recoveryError) =>
              recoveryErrors.push(recoveryError)
            )
            if (recoveryErrors.length > 0) {
              throw new AggregateError(
                [error, ...recoveryErrors],
                `Failed to apply and restore remote Skill update: ${options.skillId}`
              )
            }
            throw error
          }
        })
      )
    } finally {
      if (fetched.tempDir) await safeRemoveDirectory(fetched.tempDir)
    }
  }

  /** Resolve the update source for either a marketplace fetch or a local `file:` directory. */
  private fetchUpdateSource(
    skill: InstalledSkill
  ): Promise<{ skillDir: string; tempDir: string | null; sourceUrl: string }> {
    if (skill.source === 'system') return this.fetchLocalSkill(skill.sourceUrl!)
    return this.fetchRemote(skill.sourceUrl!)
  }

  /**
   * Snapshot a system skill's `file:` origin into a caller-owned temp directory. Hashing,
   * metadata and installation all read that immutable copy, so a concurrent external sync cannot
   * change the source between the check and the publish. Callers remove `tempDir` when done.
   */
  private async fetchLocalSkill(sourceUrl: string): Promise<{ skillDir: string; tempDir: string; sourceUrl: string }> {
    let sourcePath: string
    try {
      sourcePath = fileURLToPath(sourceUrl)
    } catch {
      throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_UNSUPPORTED, 'Skill source URL is not installable')
    }
    let canonicalPath: string
    try {
      canonicalPath = await fs.promises.realpath(sourcePath)
    } catch {
      throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_UNSUPPORTED, 'System skill source is unavailable')
    }
    await this.assertLocalUpdateSourceInBounds(canonicalPath)
    const snapshot = await this.snapshotLocalSkillSource(canonicalPath)
    return { skillDir: snapshot.snapshotDir, tempDir: snapshot.tempDir, sourceUrl: pathToFileURL(canonicalPath).href }
  }

  private fetchRemote(sourceUrl: string) {
    const parsed = parseSkillSourceUrl(sourceUrl)
    if (!parsed) {
      throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_UNSUPPORTED, 'Skill source URL is not installable')
    }
    const installSource = parsed.installSource
    const [source, ...identifier] = installSource.split(':')
    return fetchRemoteSkill(source, identifier.join(':'))
  }

  private hasSupportedSkillUpdateProvenance(skill: InstalledSkill): boolean {
    if (skill.source === 'system') return hasSkillLocalUpdateProvenance(skill)
    if (!hasSkillRemoteUpdateProvenance(skill)) return false
    return parseSkillSourceUrl(skill.sourceUrl!)?.sourceRegistry !== 'clawhub.ai'
  }

  private createRemoteRevision(input: {
    skillId: string
    sourceUrl: string
    baselineHash: string
    currentHash: string
    remoteHash: string
  }): string {
    return createHash('sha256').update(JSON.stringify(input)).digest('hex')
  }

  /**
   * Reconcile the managed library (Data/Skills) with the `agent_global_skill`
   * catalog: adopt skills present on disk but missing a row, refresh projected metadata,
   * and prune non-builtin rows whose files are gone. Builtins
   * are owned by `installBuiltinSkills`; direct changes are not adopted and fail mirror
   * integrity checks. Reconcile never replaces the persisted installation baseline.
   */
  private async reconcileLibraryToDb(): Promise<void> {
    const storageRoot = application.getPath('feature.agents.skills')
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(storageRoot, { withFileTypes: true })
    } catch (error) {
      // A whole-root read failure (or a not-yet-created root) is transient — never
      // prune on it, or a hiccup would drop every skill and its enablement.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('Failed to scan skill library; skipping DB reconcile', {
          error: error instanceof Error ? error.message : String(error)
        })
      }
      return
    }

    const dbSkills = agentGlobalSkillService.listAll()
    const dbGroups = new Map<string, InstalledSkill[]>()
    for (const skill of dbSkills) {
      const key = normalizeFolderKey(skill.folderName)
      const group = dbGroups.get(key)
      if (group) group.push(skill)
      else dbGroups.set(key, [skill])
    }
    const dbByFolder = new Map(
      [...dbGroups.entries()].flatMap(([key, group]) => (group.length === 1 ? [[key, group[0]] as const] : []))
    )
    const conflictingDbKeys = new Set<string>()
    for (const [folderKey, group] of dbGroups) {
      if (group.length > 1) {
        conflictingDbKeys.add(folderKey)
        logger.warn('Rejected case-colliding skill catalog rows during reconcile', {
          folderKey,
          folderNames: group.map((skill) => skill.folderName)
        })
      }
    }
    const onDisk = new Set<string>()
    // Every skill folder physically enumerated on disk, regardless of whether its descriptor is
    // currently readable. Pruning keys off THIS set, not off a successful descriptor read: an editor
    // saving a SKILL.md atomically briefly removes it (both casings ENOENT), and that transient
    // window must not be mistaken for the skill being deleted — which would cascade-delete the
    // catalog row and every agent's enablement via the agent_skill FK.
    const presentFolders = new Set<string>()
    const directoryGroups = new Map<string, fs.Dirent[]>()
    for (const entry of entries) {
      // Hidden entries (an install's `.<name>.bak` backup, temporary dirs, …) are bookkeeping, never
      // skills — skip them so a backup can't be adopted as a phantom skill.
      if (entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) {
        logger.warn('Rejected symlink in managed skill library', { folderName: entry.name })
        try {
          await fs.promises.unlink(path.join(storageRoot, entry.name))
        } catch (error) {
          logger.warn('Failed to remove rejected managed-library symlink', {
            folderName: entry.name,
            error: error instanceof Error ? error.message : String(error)
          })
        }
        continue
      }
      if (!entry.isDirectory()) continue
      const folderKey = normalizeFolderKey(entry.name)
      const group = directoryGroups.get(folderKey)
      if (group) group.push(entry)
      else directoryGroups.set(folderKey, [entry])
    }

    for (const [folderKey, group] of directoryGroups) {
      presentFolders.add(folderKey)
      if (group.length > 1) {
        logger.warn('Rejected case-colliding skill library folders', {
          folderNames: group.map((entry) => entry.name)
        })
        continue
      }
      const [entry] = group
      const dir = path.join(storageRoot, entry.name)
      // The scanner/parser accept lowercase `skill.md`, but the mirror + SDK load `SKILL.md`, so
      // normalize first — else a lowercase-only skill enters the catalog yet never loads.
      await this.normalizeSkillMdCasing(dir)
      const read = await this.readSkillMdState(dir)
      if (read.status === 'found') {
        onDisk.add(entry.name)
      } else if (read.status === 'error') {
        logger.warn('Skill descriptor unreadable during reconcile; keeping any catalog row', {
          folderName: entry.name
        })
      }
      // 'found' → adopt/refresh below. 'missing'/'error' → present folder with no usable descriptor:
      // not adopted, and the presentFolders guard below keeps any existing row + enablement intact.
    }

    for (const folderName of onDisk) {
      const folderKey = normalizeFolderKey(folderName)
      if (conflictingDbKeys.has(folderKey)) continue

      const existing = dbByFolder.get(folderKey)
      if (existing?.source === 'builtin') {
        // Builtins are owned by the bundled source and synchronized before reconcile. Never adopt
        // out-of-band writes as new trusted builtin metadata; linkMirror verifies the full directory
        // hash and removes the mirror when canonical content no longer matches the trusted DB hash.
        continue
      }
      let metadata: Awaited<ReturnType<typeof parseSkillMetadata>>
      try {
        metadata = await parseSkillMetadata(path.join(storageRoot, folderName), folderName, 'skills')
      } catch (error) {
        logger.warn('Failed to parse library skill during reconcile; skipping', {
          folderName,
          error: error instanceof Error ? error.message : String(error)
        })
        continue
      }
      if (!metadata) continue
      const tags = metadata.tags ?? []

      if (existing) {
        if (this.hasMetadataChanges(existing, metadata)) {
          agentGlobalSkillService.update(existing.id, {
            name: metadata.name,
            description: metadata.description ?? null,
            author: metadata.author ?? null,
            version: metadata.version ?? null,
            tags
          })
        }
      } else {
        const contentHash = await this.installer.computeContentHash(path.join(storageRoot, folderName))
        agentGlobalSkillService.insert({
          name: metadata.name,
          description: metadata.description ?? null,
          folderName,
          source: 'local',
          sourceUrl: null,
          namespace: null,
          author: metadata.author ?? null,
          version: metadata.version ?? null,
          tags,
          contentHash
        })
        logger.info('Adopted library skill into catalog', { folderName })
      }
    }

    for (const skill of dbSkills) {
      if (skill.source === 'builtin') continue
      // Prune ONLY when the whole folder is gone from disk. A present folder whose descriptor is
      // momentarily missing/unreadable (atomic save, EACCES) keeps its row — see presentFolders.
      if (presentFolders.has(normalizeFolderKey(skill.folderName))) continue
      // Agent file tools write outside mutationLock. Recheck the canonical path immediately before
      // deleting so a folder recreated after the initial readdir snapshot keeps its row and all
      // agent_skill enablement.
      try {
        await fs.promises.lstat(this.getSkillStoragePath(skill.folderName))
        continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.warn('Failed to verify missing skill folder; keeping catalog row', {
            folderName: skill.folderName,
            error: error instanceof Error ? error.message : String(error)
          })
          continue
        }
      }
      agentGlobalSkillService.deleteById(skill.id)
      await this.unlinkMirror(skill.folderName)
      logger.info('Pruned skill whose library folder was removed', { folderName: skill.folderName })
    }
  }

  /**
   * Heal the app-owned CLAUDE_CONFIG_DIR/skills mirror and drop entries whose DB row
   * is gone. POSIX authored skills use symlinks; Windows skills and builtins use copies.
   */
  private async reconcileMirror(): Promise<void> {
    const all = agentGlobalSkillService.listAll()
    const known = new Set(all.map((s) => normalizeFolderKey(s.folderName)))
    const groups = new Map<string, InstalledSkill[]>()
    for (const skill of all) {
      const key = normalizeFolderKey(skill.folderName)
      const group = groups.get(key)
      if (group) group.push(skill)
      else groups.set(key, [skill])
    }

    for (const [folderKey, group] of groups) {
      if (group.length > 1) {
        logger.warn('Removed mirrors for case-ambiguous catalog skills', {
          folderKey,
          folderNames: group.map((skill) => skill.folderName)
        })
        for (const skill of group) {
          await this.unlinkMirror(skill.folderName)
        }
        continue
      }
      const skill = group[0]
      await this.linkMirror(skill.folderName)
    }

    const root = this.getMirrorRoot()
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(root, { withFileTypes: true })
    } catch {
      entries = []
    }

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const folderName = entry.name
      if (known.has(normalizeFolderKey(folderName))) continue

      // This is an app-owned one-way projection. Unknown entries are either stale POSIX symlinks,
      // stale Windows directory copies, or out-of-band writes; none belong in the SDK discovery root.
      await this.unlinkMirror(folderName)
    }
    if (application.get('PreferenceService').get('agent.skills.external_export.enabled') === false) {
      try {
        await this.pruneExternalExports()
      } catch (error) {
        logger.warn('Failed to prune external skill exports', { error })
      }
    }
  }

  /**
   * Read a skill descriptor with a three-state result so a transient read failure is not mistaken
   * for deletion: `found` (content), `missing` (no SKILL.md at all — ENOENT for both casings), or
   * `error` (a descriptor exists but reading it threw — EACCES / EIO / atomic-replace window).
   */
  private async readSkillMdState(
    dir: string
  ): Promise<{ status: 'found'; content: string } | { status: 'missing' } | { status: 'error' }> {
    let sawError = false
    for (const variant of ['SKILL.md', 'skill.md']) {
      try {
        return { status: 'found', content: await fs.promises.readFile(path.join(dir, variant), 'utf-8') }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') sawError = true
      }
    }
    return sawError ? { status: 'error' } : { status: 'missing' }
  }

  /**
   * Normalize a library skill's descriptor to the SDK's expected `SKILL.md` casing. The scanner
   * and parser accept lowercase `skill.md`, but the mirror + SDK load `SKILL.md`, so a lowercase-only
   * skill would enter the catalog yet never load. No-op when an uppercase descriptor already
   * resolves (including on case-insensitive filesystems, where the two names are the same file).
   */
  private async normalizeSkillMdCasing(dir: string): Promise<void> {
    try {
      await fs.promises.access(path.join(dir, 'SKILL.md'))
      return
    } catch {
      // No uppercase descriptor resolves — check for a lowercase one to rename.
    }
    try {
      await fs.promises.access(path.join(dir, 'skill.md'))
    } catch {
      return
    }
    try {
      await fs.promises.rename(path.join(dir, 'skill.md'), path.join(dir, 'SKILL.md'))
      logger.info('Normalized skill descriptor to SKILL.md', { dir })
    } catch (error) {
      logger.warn('Failed to normalize skill descriptor casing', {
        dir,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private computeBuiltinDirectoryHash(skillDir: string): Promise<string> {
    return this.installer.computeContentHash(skillDir, {
      ignoredRelativePaths: [BUILTIN_VERSION_FILE]
    })
  }

  private hasMetadataChanges(skill: InstalledSkill, metadata: Awaited<ReturnType<typeof parseSkillMetadata>>): boolean {
    const tags = metadata.tags ?? []
    return (
      skill.name !== metadata.name ||
      skill.description !== (metadata.description ?? null) ||
      skill.author !== (metadata.author ?? null) ||
      skill.version !== (metadata.version ?? null) ||
      skill.sourceTags.length !== tags.length ||
      skill.sourceTags.some((tag, index) => tag !== tags[index])
    )
  }

  private isLegacySkillsShReinstall(existing: InstalledSkill, sourceUrl: string | null, folderName: string): boolean {
    if (
      existing.source !== 'marketplace' ||
      !existing.sourceUrl ||
      !sourceUrl ||
      isSkillDirectoryContentHash(existing.contentHash)
    ) {
      return false
    }

    const parsed = parseSkillSourceUrl(sourceUrl)
    if (parsed?.sourceRegistry !== 'skills.sh') return false
    const [owner, repo, skillName, ...extraParts] = parsed.installSource.slice('skills.sh:'.length).split('/')
    if (
      !owner ||
      !repo ||
      !skillName ||
      extraParts.length > 0 ||
      normalizeFolderKey(sanitizeFolderName(skillName)) !== normalizeFolderKey(folderName)
    ) {
      return false
    }

    try {
      const legacyUrl = new URL(existing.sourceUrl)
      const [legacyOwner, legacyRepo, ...legacyPath] = legacyUrl.pathname.split('/').filter(Boolean)
      return (
        legacyUrl.protocol === 'https:' &&
        legacyUrl.hostname.toLowerCase() === 'github.com' &&
        !legacyUrl.search &&
        !legacyUrl.hash &&
        legacyPath.length === 0 &&
        legacyOwner?.toLowerCase() === owner.toLowerCase() &&
        legacyRepo?.replace(/\.git$/i, '').toLowerCase() === repo.toLowerCase()
      )
    } catch {
      return false
    }
  }

  private findCatalogSkillCaseInsensitive(folderName: string): InstalledSkill | null {
    const key = normalizeFolderKey(folderName)
    const matches = agentGlobalSkillService.listAll().filter((skill) => normalizeFolderKey(skill.folderName) === key)
    if (matches.length > 1) {
      throw new Error(
        `Multiple catalog skills conflict by case for "${folderName}": ${matches.map((skill) => skill.folderName).join(', ')}`
      )
    }
    return matches[0] ?? null
  }

  private async findStorageFolderCaseInsensitive(folderName: string): Promise<string | null> {
    const storageRoot = application.getPath('feature.agents.skills')
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(storageRoot, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const key = normalizeFolderKey(folderName)
    const matches = entries.filter((entry) => !entry.name.startsWith('.') && normalizeFolderKey(entry.name) === key)
    if (matches.length > 1) {
      throw new Error(
        `Multiple library directories conflict by case for "${folderName}": ${matches.map((entry) => entry.name).join(', ')}`
      )
    }
    return matches[0]?.name ?? null
  }

  /**
   * Atomically publish a bundled skill and synchronize its DB row under the
   * same library mutation lock used by install, uninstall, and reconcile.
   *
   * - If the row exists and files weren't updated, no-ops.
   * - If files were updated, refreshes the metadata row in-place.
   * - If the row is missing (first install), inserts it.
   *
   * Per-agent enablement needs no fan-out here: `AgentGlobalSkillService.list()`
   * defaults a builtin skill to enabled for every agent until a user explicitly
   * toggles it off, so a fresh `agent_global_skill` row is enabled everywhere —
   * for existing and future agents alike — without any `agent_skill` rows.
   */
  async syncBuiltinSkill(
    folderName: string,
    sourcePath: string,
    appVersion: string,
    namespace: string | null = null
  ): Promise<boolean> {
    return this.mutationLock.runExclusive(async () => {
      const existing = this.findCatalogSkillCaseInsensitive(folderName)
      if (existing && existing.source !== 'builtin') {
        throw new Error(
          `Folder name "${folderName}" is already used by a ${existing.source} skill; refusing to overwrite it with a builtin.`
        )
      }
      if (existing && existing.namespace !== namespace) {
        throw new Error(
          `Folder name "${folderName}" belongs to builtin namespace "${existing.namespace ?? 'default'}"; ` +
            `refusing to overwrite it with "${namespace ?? 'default'}".`
        )
      }

      const storageEntry = await this.findStorageFolderCaseInsensitive(folderName)
      const destFolderName = existing?.folderName ?? storageEntry ?? folderName
      const destPath = this.getSkillStoragePath(destFolderName)
      const sourceHash = await this.computeBuiltinDirectoryHash(sourcePath)
      if (!existing && storageEntry) {
        try {
          await fs.promises.access(path.join(destPath, BUILTIN_VERSION_FILE))
          const installedHash = await this.computeBuiltinDirectoryHash(destPath)
          if (installedHash !== sourceHash) {
            throw new Error('content does not match the bundled builtin')
          }
        } catch {
          throw new Error(
            `Folder name "${folderName}" conflicts with an existing user-authored library directory "${storageEntry}".`
          )
        }
      }

      let filesUpdated = true
      try {
        const installedVersion = (await fs.promises.readFile(path.join(destPath, BUILTIN_VERSION_FILE), 'utf-8')).trim()
        const installedHash = await this.computeBuiltinDirectoryHash(destPath)
        filesUpdated = installedVersion !== appVersion || installedHash !== sourceHash
      } catch {
        filesUpdated = true
      }

      if (filesUpdated) {
        await this.installer.install(sourcePath, destPath)
        await fs.promises.writeFile(path.join(destPath, BUILTIN_VERSION_FILE), appVersion, 'utf-8')
      }

      // Builtin contentHash is the trusted install baseline excluding Cherry's version marker.
      if (existing && !filesUpdated && existing.contentHash === sourceHash) {
        await this.linkMirror(destFolderName)
        return false
      }

      const metadata = await parseSkillMetadata(destPath, folderName, 'skills')
      const tags = metadata.tags ?? []

      if (existing) {
        agentGlobalSkillService.update(existing.id, {
          name: metadata.name,
          description: metadata.description ?? null,
          author: metadata.author ?? null,
          version: metadata.version ?? null,
          tags,
          contentHash: sourceHash,
          namespace
        })
      } else {
        agentGlobalSkillService.insert({
          name: metadata.name,
          description: metadata.description ?? null,
          folderName: destFolderName,
          source: 'builtin',
          sourceUrl: null,
          namespace,
          author: metadata.author ?? null,
          version: metadata.version ?? null,
          tags,
          contentHash: sourceHash
        })
      }

      await this.linkMirror(destFolderName)
      logger.info('Built-in skill synced to DB', { folderName: destFolderName, firstInstall: !existing, filesUpdated })
      return filesUpdated
    })
  }

  private async uninstallLocked(skill: InstalledSkill): Promise<void> {
    const skillPath = this.getSkillStoragePath(skill.folderName)
    if (!(await this.unlinkMirror(skill.folderName))) {
      throw new Error(`Failed to remove skill mirrors: ${skill.folderName}`)
    }
    await this.installer.uninstall(skillPath)
    agentGlobalSkillService.deleteById(skill.id)
    logger.info('Skill uninstalled', { skillId: skill.id, folderName: skill.folderName })
  }
}

export const skillService = new SkillService()
