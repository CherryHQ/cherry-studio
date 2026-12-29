import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Mutex } from 'async-mutex'

import { application } from '@application'
import type { PluginComponentRow } from '@data/db/schemas/pluginComponent'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { agentService } from '@data/services/AgentService'
import { normalizeComponentRelativePath, pluginComponentService } from '@data/services/PluginComponentService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { loggerService } from '@logger'
import { resolveAgentMcpToolExposure } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { isWin } from '@main/core/platform'
import { runPathMutationExclusive } from '@main/services/file'
import { allowsBuiltinSkill } from '@main/services/plugins/builtinAgentPlugins'
import { builtinSkillOwner } from '@main/services/plugins/builtinPluginCatalog'
import { isOutsidePath, isPathInside } from '@main/utils/file'
import { findAllSkillDirectories, findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'
import { getShellEnv } from '@main/utils/shellEnv'
import { SkillRemoteUpdateError } from '@main/utils/skillErrors'
import { normalizeFolderKey, resolvePluginSkillFolderName, sanitizeFolderName } from '@main/utils/skillNaming'
import type { InstalledSkill, ListSkillsQuery } from '@shared/data/api/schemas/skills'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import { skillErrorCodes } from '@shared/ipc/errors/skill'
import type { SkillCatalogEntry } from '@shared/types/skill'
import type { SkillToggleOptions, SystemSkillCandidate, SystemSkillPlacement } from '@shared/types/skill'

import { exportSkillArchive } from './skillArchive'
import { isSkillExternallyExportable } from './skillExportPolicy'
import { SkillInstaller } from './SkillInstaller'
import { buildSystemSkillSources } from './systemSkillSources'

const logger = loggerService.withContext('SkillService')

const SKILLS_PLUGIN_MANIFEST = `${JSON.stringify({ name: 'cherry-studio-skills' }, null, 2)}\n`
const BUILTIN_VERSION_FILE = '.version'

function isPackageBackedPluginSkill(
  skill: Pick<InstalledSkill, 'sourcePluginId' | 'sourcePluginSkillPath'>
): skill is { sourcePluginId: string; sourcePluginSkillPath: string } {
  return (
    Boolean(skill.sourcePluginId) &&
    typeof skill.sourcePluginSkillPath === 'string' &&
    skill.sourcePluginSkillPath.length > 0
  )
}

function normalizePluginSkillRelativePath(relativeDir: string): string {
  const normalized = normalizeComponentRelativePath(relativeDir)
  if (!normalized) {
    throw new Error(`Invalid plugin skill relative path: ${relativeDir}`)
  }
  return normalized
}

export interface PreparedPluginSkillComponentEntry {
  readonly componentKey: string
  readonly targetId: string
  readonly relativePath: string
}

export interface PreparedPluginSkillsSync {
  readonly skills: InstalledSkill[]
  readonly componentEntries: readonly PreparedPluginSkillComponentEntry[]
  commit(): Promise<void>
  rollback(): Promise<void>
}

/**
 * Skill management service.
 *
 * Non-plugin and builtin skills are stored in `{dataPath}/Skills/{folderName}/`, while
 * package-backed plugin skills (`sourcePluginId` + `sourcePluginSkillPath`) load directly from
 * immutable `{dataPath}/PluginsPackages/{sourcePluginId}/{sourcePluginSkillPath}`. Managed
 * skills are mirrored into `CLAUDE_CONFIG_DIR/skills` at install / uninstall / startup reconcile
 * — see `linkMirror` / `reconcileSkills`. Per-session the SDK receives only a name whitelist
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

  constructor() {
    this.installer = new SkillInstaller()
  }

  /**
   * Run a filesystem + DB publication under the same serialized owner as installs,
   * uninstalls, builtin sync and reconcile. Legacy system re-sync and remote apply
   * paths in `PluginSkillDistribution` publish outside `SkillService` today; running
   * them here prevents a scoped reconcile from observing the `rename(dest, .bak)` →
   * recreate window as `ENOENT` and pruning the row plus per-agent enablement.
   */
  async runSkillMutationExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.mutationLock.runExclusive(() => runPathMutationExclusive(fn))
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
    const skills = agentGlobalSkillService.list(query)
    if (!query.agentId) return skills
    const agent = agentService.getAgent(query.agentId)
    if (!agent) return skills
    const hostTools = resolveAgentMcpToolExposure(agent, { channelLinked: false }).hostTools
    return skills.filter((skill) => allowsBuiltinSkill(skill, agent.disabledTools, hostTools))
  }

  /** Enable or disable a skill for a specific agent. */
  toggle(options: SkillToggleOptions): InstalledSkill | null {
    const skill = agentGlobalSkillService.getById(options.skillId)
    if (!skill) return null

    agentGlobalSkillService.upsertJoin(options.agentId, options.skillId, options.isEnabled)

    return { ...skill, isEnabled: skill.isGlobalEnabled && options.isEnabled }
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
  getInstalledSkillDirectory(
    skill: Pick<InstalledSkill, 'folderName' | 'source' | 'sourceUrl' | 'sourcePluginId' | 'sourcePluginSkillPath'>
  ): string {
    if (isPackageBackedPluginSkill(skill)) {
      return this.resolvePluginPackageSkillPath(skill.sourcePluginId, skill.sourcePluginSkillPath)
    }
    const rootPath = path.resolve(application.getPath('feature.agents.skills'))
    const skillPath = path.resolve(rootPath, skill.folderName)
    const relativePath = path.relative(rootPath, skillPath)
    if (!relativePath || isOutsidePath(relativePath)) {
      throw new Error(`Invalid managed Skill folder: ${skill.folderName}`)
    }
    return skillPath
  }

  private resolvePluginPackageSkillPath(pluginId: string, relativeDir: string): string {
    if (
      !pluginId ||
      pluginId === '.' ||
      pluginId === '..' ||
      pluginId.includes('/') ||
      pluginId.includes('\\') ||
      pluginId !== path.basename(pluginId)
    ) {
      throw new Error(`Invalid plugin ID for managed Skill: ${pluginId}`)
    }
    const packagesRoot = path.resolve(application.getPath('feature.plugins.packages'))
    const pluginRoot = path.resolve(packagesRoot, pluginId)
    const relativePlugin = path.relative(packagesRoot, pluginRoot)
    if (!relativePlugin || isOutsidePath(relativePlugin)) {
      throw new Error(`Invalid plugin package root: ${pluginId}`)
    }
    const normalizedRelative = normalizePluginSkillRelativePath(relativeDir)
    const skillPath = path.resolve(pluginRoot, normalizedRelative)
    const relativeSkill = path.relative(pluginRoot, skillPath)
    if (relativeSkill && isOutsidePath(relativeSkill)) {
      throw new Error(`Plugin skill path escapes package root: ${relativeDir}`)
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
        application.getPath('feature.plugins.packages'),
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
      if (skill.sourcePluginId) {
        throw new IpcError(
          IpcErrorCode.VALIDATION_FAILED,
          `Skill "${skill.name}" is managed by plugin "${skill.sourcePluginId}" and must be uninstalled from Plugins settings`
        )
      }
      await this.uninstallLocked(skill)
    })
  }

  /** Remove an app-owned conditional builtin without touching a colliding user skill. */
  async uninstallBuiltinSkill(folderName: string, namespace: string | null): Promise<boolean> {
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
   * Pre-validate and stage plugin-bundled skills without duplicating files into `Data/Skills/`,
   * deferring DB cleanup of stale/legacy entries until `commit()`.
   */
  async preparePluginSkillsSync(
    pluginId: string,
    skills: ReadonlyArray<{
      readonly componentKey?: string
      readonly folderName: string
      readonly relativeDir: string
      readonly sourceDir: string
      readonly sourceUrl: string | null
      readonly namespace?: string | null
      readonly existingSkillId?: string | null
      readonly matchByProvenance?: boolean
      /**
       * Persist this checked digest as the baseline instead of hashing the live
       * installed tree, so an external save landing after publication (but before
       * this projection) cannot be adopted as the baseline and made invisible.
       * The caller must have verified it against the staged package tree.
       */
      readonly expectedContentHash?: string
    }>,
    enabled: boolean,
    options?: { readonly deferRollbackMirrorRelink?: boolean }
  ): Promise<PreparedPluginSkillsSync> {
    return this.mutationLock.runExclusive(async () => {
      const previous = agentGlobalSkillService.listBySourcePluginId(pluginId)
      const seenFolderKeys = new Map<string, string>()
      const claimedExistingIds = new Set<string>()
      const provenanceCounts = new Map<string, number>()

      for (const skill of skills) {
        if (!skill.matchByProvenance || !skill.sourceUrl) continue
        const provKey = `${skill.namespace ?? pluginId}\0${skill.sourceUrl}`
        provenanceCounts.set(provKey, (provenanceCounts.get(provKey) ?? 0) + 1)
      }

      type ValidatedPlanItem = {
        readonly skill: (typeof skills)[number]
        readonly componentKey: string
        readonly normalizedRelativeDir: string
        readonly existing: InstalledSkill | null
        readonly destFolderName: string
        readonly metadata: Awaited<ReturnType<typeof parseSkillMetadata>>
        readonly contentHash: string
      }

      const plan: ValidatedPlanItem[] = []

      // Phase 1: Validate collisions and ownership across all skills before touching disk or metadata I/O.
      const candidates: Array<{
        readonly skill: (typeof skills)[number]
        readonly componentKey: string
        readonly existing: InstalledSkill | null
        readonly destFolderName: string
      }> = []

      for (const skill of skills) {
        const componentKey = skill.componentKey ?? skill.folderName
        const desiredFolderName = resolvePluginSkillFolderName(pluginId, skill.folderName)
        const folderKey = normalizeFolderKey(desiredFolderName)
        const collidingInput = seenFolderKeys.get(folderKey)
        if (collidingInput !== undefined) {
          throw new Error(
            `Plugin "${pluginId}" has colliding managed skill folder "${desiredFolderName}" for "${collidingInput}" and "${skill.folderName}".`
          )
        }
        seenFolderKeys.set(folderKey, skill.folderName)

        const folderMatch = this.findCatalogSkillCaseInsensitive(desiredFolderName)
        if (folderMatch && folderMatch.sourcePluginId !== pluginId) {
          throw new Error(
            `Skill folder "${desiredFolderName}" is already owned by another source (${folderMatch.source}); refusing to overwrite it for plugin "${pluginId}".`
          )
        }

        const existingByComponent = pluginComponentService.getByPluginAndKey(pluginId, 'skill', componentKey)
        const componentMatchedRow = existingByComponent
          ? (previous.find((row) => row.id === existingByComponent.targetId && !claimedExistingIds.has(row.id)) ?? null)
          : null

        let existing: InstalledSkill | null = null
        if (componentMatchedRow && (!folderMatch || folderMatch.id === componentMatchedRow.id)) {
          existing = componentMatchedRow
        } else if (folderMatch && !claimedExistingIds.has(folderMatch.id)) {
          existing = folderMatch
        } else if (!folderMatch) {
          if (skill.existingSkillId) {
            existing =
              previous.find((row) => row.id === skill.existingSkillId && !claimedExistingIds.has(row.id)) ?? null
          }
          if (!existing && skill.matchByProvenance && skill.sourceUrl) {
            const provKey = `${skill.namespace ?? pluginId}\0${skill.sourceUrl}`
            if (provenanceCounts.get(provKey) === 1) {
              const provMatches = previous.filter(
                (row) =>
                  !claimedExistingIds.has(row.id) &&
                  row.sourceUrl === skill.sourceUrl &&
                  (row.namespace ?? pluginId) === (skill.namespace ?? pluginId)
              )
              if (provMatches.length === 1) {
                existing = provMatches[0]
              }
            }
          }
        }

        if (existing) {
          claimedExistingIds.add(existing.id)
        }

        const destFolderName =
          folderMatch && existing && folderMatch.id === existing.id ? folderMatch.folderName : desiredFolderName
        const storageEntry = await this.findStorageFolderCaseInsensitive(destFolderName)
        if (
          storageEntry &&
          (!existing || normalizeFolderKey(storageEntry) !== normalizeFolderKey(existing.folderName))
        ) {
          throw new Error(
            `Skill folder "${destFolderName}" conflicts with an existing library directory "${storageEntry}".`
          )
        }

        candidates.push({ skill, componentKey, existing, destFolderName })
      }

      for (const { skill, componentKey, existing, destFolderName } of candidates) {
        const normalizedRelativeDir = normalizePluginSkillRelativePath(skill.relativeDir)
        const expectedPackageDir = this.resolvePluginPackageSkillPath(pluginId, normalizedRelativeDir)
        const [sourceRealPath, expectedRealPath] = await Promise.all([
          fs.promises.realpath(skill.sourceDir),
          fs.promises.realpath(expectedPackageDir)
        ])
        if (sourceRealPath !== expectedRealPath) {
          throw new Error(
            `Plugin skill source "${skill.sourceDir}" does not match package path "${expectedPackageDir}".`
          )
        }

        await this.normalizeSkillMdCasing(skill.sourceDir)
        const metadata = await parseSkillMetadata(skill.sourceDir, skill.folderName, 'skills')
        const contentHash = skill.expectedContentHash ?? (await this.installer.computeContentHash(skill.sourceDir))

        plan.push({ skill, componentKey, normalizedRelativeDir, existing, destFolderName, metadata, contentHash })
      }

      const insertedRecords: Array<{ id: string; destFolderName: string }> = []
      const updatedRecords: Array<{
        id: string
        destFolderName: string
        previous: InstalledSkill
        previousComponent: PluginComponentRow | null
      }> = []
      const legacyStorageCleanups: string[] = []
      let dbApplied = false

      const rollbackStaged = async () => {
        for (const rec of insertedRecords) {
          await this.unlinkMirror(rec.destFolderName).catch(() => false)
        }
        for (const rec of updatedRecords) {
          if (normalizeFolderKey(rec.destFolderName) !== normalizeFolderKey(rec.previous.folderName)) {
            await this.unlinkMirror(rec.destFolderName).catch(() => false)
          }
        }
        if (dbApplied) {
          application.get('DbService').withWriteTx((tx) => {
            const installationExists = pluginInstallationService.getByIdTx(tx, pluginId) !== null
            for (const rec of insertedRecords) {
              agentGlobalSkillService.deleteByIdTx(tx, rec.id)
            }
            for (const rec of updatedRecords) {
              agentGlobalSkillService.updateTx(tx, rec.id, {
                name: rec.previous.name,
                folderName: rec.previous.folderName,
                description: rec.previous.description,
                author: rec.previous.author,
                version: rec.previous.version,
                tags: rec.previous.sourceTags ?? [],
                contentHash: rec.previous.contentHash,
                source: rec.previous.source,
                sourceUrl: rec.previous.sourceUrl,
                namespace: rec.previous.namespace
              })
              if (rec.previousComponent && installationExists) {
                pluginComponentService.upsertTx(tx, {
                  pluginId: rec.previousComponent.pluginId,
                  kind: 'skill',
                  componentKey: rec.previousComponent.componentKey,
                  targetId: rec.id,
                  relativePath: rec.previousComponent.relativePath
                })
              } else {
                pluginComponentService.deleteByTargetTx(tx, 'skill', rec.id)
              }
            }
          })
        }
        if (!options?.deferRollbackMirrorRelink) {
          for (const rec of updatedRecords) {
            await this.linkMirror(rec.previous.folderName).catch(() => false)
          }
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
      const componentEntries: PreparedPluginSkillComponentEntry[] = []
      const syncedIds = new Set<string>()

      try {
        application.get('DbService').withWriteTx((tx) => {
          const installationExists = pluginInstallationService.getByIdTx(tx, pluginId) !== null
          for (const item of plan) {
            const tags = item.metadata.tags ?? []
            if (item.existing) {
              const previousComponent = pluginComponentService.getByTargetTx(tx, 'skill', item.existing.id)
              updatedRecords.push({
                id: item.existing.id,
                destFolderName: item.destFolderName,
                previous: item.existing,
                previousComponent
              })
              if (!isPackageBackedPluginSkill(item.existing)) {
                legacyStorageCleanups.push(item.existing.folderName)
              }
              agentGlobalSkillService.updateTx(tx, item.existing.id, {
                name: item.metadata.name,
                folderName: item.destFolderName,
                description: item.metadata.description ?? null,
                author: item.metadata.author ?? null,
                version: item.metadata.version ?? null,
                tags,
                contentHash: item.contentHash,
                source: 'plugin',
                sourceUrl: item.skill.sourceUrl,
                namespace: item.skill.namespace ?? pluginId
              })
              if (installationExists) {
                pluginComponentService.upsertTx(tx, {
                  pluginId,
                  kind: 'skill',
                  componentKey: item.componentKey,
                  targetId: item.existing.id,
                  relativePath: item.normalizedRelativeDir
                })
              }
              const updated = agentGlobalSkillService.getByIdTx(tx, item.existing.id)
              if (updated) {
                syncedIds.add(updated.id)
                results.push({
                  ...updated,
                  sourcePluginId: pluginId,
                  sourcePluginSkillPath: item.normalizedRelativeDir,
                  isGlobalEnabled: installationExists ? updated.isGlobalEnabled : enabled
                })
                componentEntries.push({
                  componentKey: item.componentKey,
                  targetId: updated.id,
                  relativePath: item.normalizedRelativeDir
                })
              }
            } else {
              const row = agentGlobalSkillService.insertTx(tx, {
                name: item.metadata.name,
                description: item.metadata.description ?? null,
                folderName: item.destFolderName,
                source: 'plugin',
                sourceUrl: item.skill.sourceUrl,
                namespace: item.skill.namespace ?? pluginId,
                author: item.metadata.author ?? null,
                version: item.metadata.version ?? null,
                tags,
                contentHash: item.contentHash
              })
              insertedRecords.push({ id: row.id, destFolderName: item.destFolderName })
              if (installationExists) {
                pluginComponentService.upsertTx(tx, {
                  pluginId,
                  kind: 'skill',
                  componentKey: item.componentKey,
                  targetId: row.id,
                  relativePath: item.normalizedRelativeDir
                })
              }
              const inserted = agentGlobalSkillService.getByIdTx(tx, row.id)
              if (!inserted) {
                throw new Error(`Failed to project plugin skill: ${item.metadata.name}`)
              }
              syncedIds.add(inserted.id)
              results.push({
                ...inserted,
                sourcePluginId: pluginId,
                sourcePluginSkillPath: item.normalizedRelativeDir,
                isGlobalEnabled: installationExists ? inserted.isGlobalEnabled : enabled
              })
              componentEntries.push({
                componentKey: item.componentKey,
                targetId: inserted.id,
                relativePath: item.normalizedRelativeDir
              })
            }
          }
          dbApplied = true
        })

        for (const item of plan) {
          await this.linkMirror(item.destFolderName, { throwOnError: true, sourceDirOverride: item.skill.sourceDir })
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
      const activeFolderKeys = new Set(plan.map((item) => normalizeFolderKey(item.destFolderName)))

      return {
        skills: results,
        componentEntries,
        commit: async () => {
          await this.mutationLock.runExclusive(async () => {
            if (settled) return
            settled = true
            try {
              for (const stale of staleSkills) {
                await this.uninstallLocked(stale)
                agentGlobalSkillService.notifySkillMembershipChange(stale.id)
              }
              for (const rec of updatedRecords) {
                if (
                  normalizeFolderKey(rec.destFolderName) !== normalizeFolderKey(rec.previous.folderName) &&
                  !activeFolderKeys.has(normalizeFolderKey(rec.previous.folderName))
                ) {
                  await this.unlinkMirror(rec.previous.folderName).catch(() => false)
                }
              }
              for (const folderName of legacyStorageCleanups) {
                await this.installer.uninstall(this.getSkillStoragePath(folderName)).catch((err) => {
                  logger.warn('Failed to remove obsolete legacy skill folder copy after plugin upgrade', {
                    pluginId,
                    folderName,
                    error: err
                  })
                })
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
   * Project a plugin package's bundled skills into the skill catalog without duplicating files
   * into `Data/Skills/`. Updates existing skills owned by `pluginId` in-place to preserve
   * `agent_skill` join rows, and removes stale skills previously projected by the same plugin.
   */
  async syncPluginSkills(
    pluginId: string,
    skills: ReadonlyArray<{
      readonly folderName: string
      readonly relativeDir: string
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
      agentGlobalSkillService.notifyGlobalEnabledChanges(skills.map((skill) => skill.id))
      logger.info('Updated plugin skills enabled state', { pluginId, count: skills.length, enabled })
    })
  }

  /** Rebuild Claude & external mirrors for all currently committed skills owned by `pluginId`. */
  async relinkPluginSkillMirrors(pluginId: string): Promise<void> {
    await this.mutationLock.runExclusive(async () => {
      const skills = agentGlobalSkillService.listBySourcePluginId(pluginId)
      for (const skill of skills) {
        await this.linkMirror(skill.folderName).catch(() => false)
      }
    })
  }

  /** Keep mirror changes under the skill lock until the plugin owner commits all row deletions. */
  async removePluginSkills<T>(pluginId: string, commit: (skills: readonly InstalledSkill[]) => T): Promise<T> {
    return this.mutationLock.runExclusive(async () => {
      const skills = agentGlobalSkillService.listBySourcePluginId(pluginId)
      let result: T
      try {
        for (const skill of skills) await this.removeSkillMirrors(skill)
        result = commit(skills)
      } catch (error) {
        for (const skill of skills) await this.linkMirror(skill.folderName).catch(() => false)
        throw error
      }
      for (const skill of skills) agentGlobalSkillService.notifySkillMembershipChange(skill.id)
      return result
    })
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
        if ((skill.source !== 'system' && !skill.sourcePluginId) || !skill.sourceUrl?.startsWith('file:')) return []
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
        [
          application.getPath('feature.agents.skills'),
          application.getPath('feature.plugins.packages'),
          this.getMirrorRoot()
        ].map((root) => fs.promises.realpath(root).catch(() => null))
      )
      return roots.some((root) => root !== null && (entryRealPath === root || isPathInside(entryRealPath, root)))
    } catch {
      return false
    }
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
  async linkMirror(
    folderName: string,
    options: {
      throwOnError?: boolean
      sourceDirOverride?: string
      catalogSkill?: InstalledSkill | null
      externalExportAppEnabled?: boolean
    } = {}
  ): Promise<boolean> {
    if (!(await this.linkClaudeMirror(folderName, options))) return false
    const skill =
      options.catalogSkill !== undefined ? options.catalogSkill : agentGlobalSkillService.getByFolderName(folderName)
    if (!skill) return true
    try {
      await this.setExportEnabled(folderName, skill.mirrorEnabled, options)
    } catch (error) {
      logger.warn('Failed to synchronize external skill export', { folderName, error })
      if (options.throwOnError) throw error
      return false
    }
    return true
  }

  private async linkClaudeMirror(
    folderName: string,
    options: { throwOnError?: boolean; sourceDirOverride?: string; catalogSkill?: InstalledSkill | null }
  ): Promise<boolean> {
    const rootDir = path.resolve(this.getMirrorRoot())
    const targetDir = path.resolve(rootDir, folderName)
    const relativeTarget = path.relative(rootDir, targetDir)
    if (!relativeTarget || relativeTarget.startsWith('..') || path.isAbsolute(relativeTarget)) {
      logger.warn('Refusing to mirror skill outside Claude config root', { folderName, targetDir })
      return false
    }

    let catalogSkill: InstalledSkill | null
    if (options.catalogSkill !== undefined) {
      catalogSkill = options.catalogSkill
    } else {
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
    }

    let sourceDir: string
    try {
      sourceDir =
        options.sourceDirOverride ??
        (catalogSkill ? this.getInstalledSkillDirectory(catalogSkill) : this.getSkillStoragePath(folderName))
    } catch (error) {
      await this.unlinkMirror(folderName)
      logger.warn('Refusing to mirror skill with invalid directory', {
        folderName,
        error: error instanceof Error ? error.message : String(error)
      })
      if (options.throwOnError) throw error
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

  private async setExportEnabled(
    folderName: string,
    enabled: boolean,
    options?: { catalogSkill?: InstalledSkill | null; externalExportAppEnabled?: boolean }
  ): Promise<void> {
    const appEnabled =
      options?.externalExportAppEnabled ??
      application.get('PreferenceService').get('agent.skills.external_export.enabled') !== false
    const skill =
      enabled && appEnabled
        ? options?.catalogSkill !== undefined
          ? options.catalogSkill
          : agentGlobalSkillService.getByFolderName(folderName)
        : null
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
        // A retained legacy system skill imported from its own export destination
        // (e.g. `~/.agents/skills/<folder>`) occupies the export target with a
        // user-owned directory. Preserve the source and refresh only the managed copy
        // plus the internal mirror instead of failing the re-sync.
        if (shouldExport && skill?.sourceUrl) {
          try {
            const sourcePath = path.resolve(fileURLToPath(skill.sourceUrl))
            const [targetReal, sourceReal] = await Promise.all([
              fs.promises.realpath(target).catch(() => path.resolve(target)),
              fs.promises.realpath(sourcePath).catch(() => path.resolve(sourcePath))
            ])
            if (targetReal === sourceReal) return
          } catch {
            // Fall through to the conflict error on path resolution failure.
          }
        }
        if (shouldExport) throw new Error(`Skill export conflicts with an existing user entry: ${target}`)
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
          // Baseline-aware recovery keeps a committed replacement that already matches
          // the persisted hash instead of restoring an obsolete backup over it. List
          // markers once and recover only affected folders to avoid per-row scans.
          try {
            const markerFolders = new Set<string>()
            try {
              const entries = await fs.promises.readdir(storageRoot, { withFileTypes: true })
              for (const entry of entries) {
                if (!entry.isDirectory()) continue
                const bakMatch = entry.name.match(/^\.(.+)\.bak$/)
                if (bakMatch?.[1]) {
                  markerFolders.add(bakMatch[1])
                  continue
                }
                const stashMatch = entry.name.match(/^\.(.+)\.bak\.stash-.*$/)
                if (stashMatch?.[1]) {
                  markerFolders.add(stashMatch[1])
                  continue
                }
                const cleanupMatch = entry.name.match(/^\.(.+)\.cleanup$/)
                if (cleanupMatch?.[1]) markerFolders.add(cleanupMatch[1])
              }
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            }
            const skipFolderNames = new Set<string>()
            for (const folderName of markerFolders) {
              let skill: ReturnType<typeof agentGlobalSkillService.getByFolderName> = null
              try {
                skill = agentGlobalSkillService.getByFolderName(folderName)
              } catch {
                skill = null
              }
              if (!skill?.folderName) continue
              skipFolderNames.add(skill.folderName)
              try {
                await this.installer.recoverInterruptedInstallWithBaseline(
                  path.join(storageRoot, skill.folderName),
                  skill.contentHash
                )
              } catch (error) {
                logger.warn('Failed baseline-aware skill recovery; falling back to generic sweep', {
                  folderName: skill.folderName,
                  error: error instanceof Error ? error.message : String(error)
                })
              }
            }
            await this.installer.recoverInterruptedInstalls(storageRoot, { skipFolderNames })
          } catch (error) {
            logger.warn('Failed baseline-aware skill recovery sweep; falling back to generic sweep', {
              error: error instanceof Error ? error.message : String(error)
            })
            await this.installer.recoverInterruptedInstalls(storageRoot)
          }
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
    if (skill.sourcePluginId || skill.source === 'plugin') {
      throw new Error(`Plugin-managed Skill is read-only: ${skill.folderName}`)
    }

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

  computeDirectoryContentHash(skillDir: string): Promise<string> {
    return this.installer.computeContentHash(skillDir)
  }

  /** Commit a verified legacy non-plugin remote skill update under the service mutation lock. */
  async applyVerifiedRemoteUpdate(options: {
    skillId: string
    expectedSourceUrl: string
    expectedContentHash: string
    expectedRevision: string
    overwriteLocalChanges: boolean
    fetchedSkillDir: string
    fetchedSourceUrl: string
    remoteHash: string
    metadata: Awaited<ReturnType<typeof parseSkillMetadata>>
    createRevision: (input: {
      skillId: string
      sourceUrl: string
      baselineHash: string
      currentHash: string
      remoteHash: string
    }) => string
  }): Promise<InstalledSkill> {
    return this.mutationLock.runExclusive(() =>
      runPathMutationExclusive(async () => {
        const currentSkill = agentGlobalSkillService.getById(options.skillId)
        if (
          !currentSkill ||
          currentSkill.source !== 'marketplace' ||
          Boolean(currentSkill.sourcePluginId) ||
          currentSkill.sourceUrl !== options.expectedSourceUrl ||
          currentSkill.contentHash !== options.expectedContentHash
        ) {
          throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update provenance changed')
        }

        const destination = this.getSkillStoragePath(currentSkill.folderName)
        const currentHash = await this.installer.computeContentHash(destination)
        const revision = options.createRevision({
          skillId: options.skillId,
          sourceUrl: currentSkill.sourceUrl,
          baselineHash: currentSkill.contentHash,
          currentHash,
          remoteHash: options.remoteHash
        })
        if (revision !== options.expectedRevision || options.remoteHash === currentSkill.contentHash) {
          throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
        }

        // Legacy `directory-sha256:` baselines never equal `directory-sha256-v2:` hashes.
        // Compare in the baseline's format so an unchanged upstream with an edited managed
        // copy rejects as stale instead of overwriting the edit with identical upstream files.
        let hasLocalChanges = currentHash !== currentSkill.contentHash
        const isLegacyBaseline =
          currentSkill.contentHash.startsWith('directory-sha256:') &&
          !currentSkill.contentHash.startsWith('directory-sha256-v2:')
        if (isLegacyBaseline) {
          try {
            const [legacyCurrentHash, legacyFetchedHash] = await Promise.all([
              this.installer.computeLegacyContentHash(destination),
              this.installer.computeLegacyContentHash(options.fetchedSkillDir)
            ])
            if (legacyFetchedHash === currentSkill.contentHash) {
              throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
            }
            hasLocalChanges = legacyCurrentHash !== currentSkill.contentHash
          } catch (error) {
            if (error instanceof SkillRemoteUpdateError) throw error
            logger.warn('Failed to compare legacy marketplace baseline for update apply', {
              skillId: options.skillId,
              error: error instanceof Error ? error.message : String(error)
            })
          }
        }
        if (hasLocalChanges && !options.overwriteLocalChanges) {
          throw new SkillRemoteUpdateError(
            skillErrorCodes.REMOTE_LOCAL_CHANGES,
            'Skill has local changes that require explicit overwrite'
          )
        }

        const prepared = await this.installer.prepareInstall(
          options.fetchedSkillDir,
          destination,
          currentSkill.contentHash
        )
        let databaseUpdated = false
        try {
          await this.linkMirror(currentSkill.folderName, { throwOnError: true })
          application.get('DbService').withWriteTx((tx) => {
            agentGlobalSkillService.updateTx(tx, options.skillId, {
              name: options.metadata.name,
              description: options.metadata.description ?? null,
              author: options.metadata.author ?? null,
              version: options.metadata.version ?? null,
              tags: options.metadata.tags ?? [],
              sourceUrl: options.fetchedSourceUrl,
              contentHash: options.remoteHash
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
      if (existing?.source === 'builtin' || Boolean(existing?.sourcePluginId) || existing?.source === 'plugin') {
        // Builtins and plugin-projected skills keep immutable ownership; stray library directories
        // cannot adopt or overwrite their catalog metadata.
        continue
      }
      let metadata: Awaited<ReturnType<typeof parseSkillMetadata>>
      try {
        metadata = await parseSkillMetadata(path.join(storageRoot, folderName), folderName, 'skills', {
          calculateSize: false
        })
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
      if (skill.source === 'builtin' || skill.sourcePluginId) continue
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

    const externalExportAppEnabled =
      application.get('PreferenceService').get('agent.skills.external_export.enabled') !== false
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
      await this.linkMirror(skill.folderName, { catalogSkill: skill, externalExportAppEnabled })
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
        agentGlobalSkillService.insert(
          {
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
          },
          { builtinPluginId: builtinSkillOwner({ source: 'builtin', folderName: destFolderName, namespace })?.id }
        )
      }

      await this.linkMirror(destFolderName)
      logger.info('Built-in skill synced to DB', { folderName: destFolderName, firstInstall: !existing, filesUpdated })
      return filesUpdated
    })
  }

  private async removeSkillMirrors(skill: InstalledSkill): Promise<void> {
    if (!(await this.unlinkMirror(skill.folderName))) {
      throw new Error(`Failed to remove skill mirrors: ${skill.folderName}`)
    }
  }

  private async uninstallLocked(skill: InstalledSkill): Promise<void> {
    await this.removeSkillMirrors(skill)
    if (!isPackageBackedPluginSkill(skill)) {
      await this.installer.uninstall(this.getSkillStoragePath(skill.folderName))
    }
    agentGlobalSkillService.deleteById(skill.id)
    logger.info('Skill uninstalled', { skillId: skill.id, folderName: skill.folderName })
  }
}

export const skillService = new SkillService()
