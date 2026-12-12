import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { Mutex } from 'async-mutex'

import { application } from '@application'
import type { PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import type { PluginInstallationRow } from '@data/db/schemas/pluginInstallation'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { normalizeFolderKey } from '@main/ai/skills/skillPaths'
import { resolvePluginSkillFolderName } from '@main/ai/skills/SkillService'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { PHASE1_CAPABILITY_METHODS, type PluginPolicySnapshot } from '@main/services/plugins'
import { copyDirectoryRecursive } from '@main/utils/fileOperations'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { PluginCatalogItem, PluginInstallPreview, PluginInstallSourceRequest } from '@shared/ipc/schemas/plugin'
import type { WindowId } from '@shared/ipc/types'

import { computeDirectoryDigest, isPathWithinAnyRoot } from './package/containment'
import { type ParsedPluginPackage, type ParsedPluginServerRuntime, parsePluginPackage } from './package/parser'
import { type FetchedPluginSource, fetchPluginSource } from './package/sourceFetcher'
import {
  applyPluginMcpProjectionTx,
  finalizePluginMcpProjection,
  removePluginMcpProjection,
  setPluginMcpProjectionEnabled,
  type StagedPluginMcpProjection
} from './projection/mcpProjector'
import {
  type PreparedPluginSkillsProjection,
  preparePluginSkillsProjection,
  removePluginSkillsProjection,
  setPluginSkillsProjectionEnabled
} from './projection/skillProjector'

const logger = loggerService.withContext('PluginManagerService')

const PREVIEW_TTL_MS = 15 * 60 * 1000
const PREVIEW_SWEEP_INTERVAL_MS = 60 * 1000

interface ResolvedPackageMetadata {
  readonly manifestSource: string
  readonly display: PluginCatalogItem['display']
  readonly skills: PluginCatalogItem['skills']
  readonly mcpServers: PluginCatalogItem['mcpServers']
  readonly diagnostics: NonNullable<PluginCatalogItem['diagnostics']>
}

interface CachedPackageMetadata {
  readonly digest: string
  readonly metadata: ResolvedPackageMetadata
}

interface PendingPreview {
  readonly previewId: string
  readonly senderId: WindowId | null
  readonly createdAt: number
  readonly stagingDir: string
  readonly fetched: FetchedPluginSource
  readonly parsed: ParsedPluginPackage
  readonly digest: string
  readonly isUpgrade: boolean
  readonly existingVersion: string | null
}

function titleCaseId(id: string): string {
  return id
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function toCatalogMetadata(parsed: ParsedPluginPackage): ResolvedPackageMetadata {
  return {
    manifestSource: parsed.manifestSource,
    display: {
      displayName: parsed.display.displayName,
      ...(parsed.display.shortDescription ? { shortDescription: parsed.display.shortDescription } : {}),
      ...(parsed.display.longDescription ? { longDescription: parsed.display.longDescription } : {}),
      ...(parsed.display.developerName ? { developerName: parsed.display.developerName } : {}),
      ...(parsed.display.category ? { category: parsed.display.category } : {}),
      ...(parsed.display.capabilities ? { capabilities: [...parsed.display.capabilities] } : {}),
      ...(parsed.display.websiteUrl ? { websiteUrl: parsed.display.websiteUrl } : {}),
      ...(parsed.display.privacyPolicyUrl ? { privacyPolicyUrl: parsed.display.privacyPolicyUrl } : {}),
      ...(parsed.display.termsOfServiceUrl ? { termsOfServiceUrl: parsed.display.termsOfServiceUrl } : {}),
      ...(parsed.display.starterPrompts ? { starterPrompts: [...parsed.display.starterPrompts] } : {}),
      ...(parsed.display.brandColor ? { brandColor: parsed.display.brandColor } : {}),
      ...(parsed.display.logoDataUrl ? { logoDataUrl: parsed.display.logoDataUrl } : {}),
      ...(parsed.display.homepage ? { homepage: parsed.display.homepage } : {}),
      ...(parsed.display.repository ? { repository: parsed.display.repository } : {}),
      ...(parsed.display.license ? { license: parsed.display.license } : {}),
      ...(parsed.display.keywords ? { keywords: [...parsed.display.keywords] } : {})
    },
    skills: parsed.skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      ...(skill.description ? { description: skill.description } : {}),
      relativeDir: skill.relativeDir
    })),
    mcpServers: parsed.mcpServers.map((server) => ({
      key: server.key,
      name: server.name,
      type: server.type,
      ...(server.command ? { command: server.command } : {}),
      ...(server.args ? { args: [...server.args] } : {}),
      ...(server.baseUrl ? { baseUrl: server.baseUrl } : {}),
      sourceFile: server.sourceFile
    })),
    diagnostics: parsed.diagnostics.map((d) => ({
      level: d.level,
      code: d.code,
      message: d.message,
      ...(d.path ? { path: d.path } : {})
    }))
  }
}

const NON_NETWORK_PHASE1_CAPABILITIES = PHASE1_CAPABILITY_METHODS.filter(
  (method) => method !== 'cap.network.fetch' && method !== 'cap.network.stream'
)
const VALID_PHASE1_CAPABILITIES = new Set<string>(PHASE1_CAPABILITY_METHODS)

function buildSandboxedPolicy(pluginId: string, serverRuntime: ParsedPluginServerRuntime): PluginPolicySnapshot {
  const networkGrants = serverRuntime.networkHosts.map((host) => ({
    kind: 'manifest-host' as const,
    host
  }))

  let capabilityGrants: readonly string[]
  if (serverRuntime.permissions !== undefined) {
    const unknown = serverRuntime.permissions.filter((perm) => !VALID_PHASE1_CAPABILITIES.has(perm))
    if (unknown.length > 0) {
      logger.warn('Ignored unsupported manifest capability permission(s)', { pluginId, unknown })
    }
    capabilityGrants = serverRuntime.permissions.filter((perm) => VALID_PHASE1_CAPABILITIES.has(perm))
  } else {
    capabilityGrants = networkGrants.length > 0 ? PHASE1_CAPABILITY_METHODS : NON_NETWORK_PHASE1_CAPABILITIES
  }

  return {
    capabilityGrants,
    networkGrants
  }
}

function rowToDescriptorSummary(
  row: PluginInstallationRow,
  liveSummary?: PluginDescriptorSummary
): PluginDescriptorSummary {
  const enabled = row.installState === 'installed-enabled'
  if (liveSummary) {
    return {
      ...liveSummary,
      builtin: false,
      installState: enabled ? 'installed-enabled' : 'installed-disabled'
    }
  }
  return {
    id: row.id,
    version: row.version ?? '0.0.0',
    builtin: false,
    installState: enabled ? 'installed-enabled' : 'installed-disabled',
    runtimeState: enabled ? 'active' : 'dormant',
    generation: 1
  }
}

function buildCatalogItem(
  row: PluginInstallationRow,
  metadata: ResolvedPackageMetadata,
  liveSummary?: PluginDescriptorSummary
): PluginCatalogItem {
  const summary = rowToDescriptorSummary(row, liveSummary)
  const source: PluginCatalogItem['source'] = row.source === 'local' || row.source === 'archive' ? row.source : 'remote'
  return {
    ...summary,
    source,
    sourceUrl: row.sourceUrl,
    manifestSource: metadata.manifestSource,
    display: metadata.display,
    skills: metadata.skills,
    mcpServers: metadata.mcpServers,
    diagnostics: metadata.diagnostics,
    installedAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

/**
 * Coordinates external plugin package installation (preview -> consent -> confirm),
 * Skills & MCP projection, enable/disable/clear-data/uninstall lifecycle, and the
 * unified catalog merging built-in server plugins with installed external packages.
 */
@Injectable('PluginManagerService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['PluginRegistryService', 'McpCatalogService', 'McpRuntimeService'])
export class PluginManagerService extends BaseService {
  private readonly pluginLocks = new Map<string, Mutex>()
  private readonly pendingPreviews = new Map<string, PendingPreview>()
  private readonly metadataCache = new Map<string, CachedPackageMetadata>()

  protected async onReady(): Promise<void> {
    await this.discoverInstalledServerPlugins()
    this.registerInterval(() => {
      void this.expirePendingPreviews()
    }, PREVIEW_SWEEP_INTERVAL_MS)
  }

  protected async onDestroy(): Promise<void> {
    this.metadataCache.clear()
    const entries = [...this.pendingPreviews.values()]
    this.pendingPreviews.clear()
    await Promise.allSettled(entries.map((entry) => fs.promises.rm(entry.stagingDir, { recursive: true, force: true })))
  }

  listPlugins(): PluginDescriptorSummary[] {
    const registry = application.get('PluginRegistryService')
    const builtins = registry.listPlugins().filter((summary) => summary.builtin)
    const installed = pluginInstallationService
      .listAll()
      .map((row) => rowToDescriptorSummary(row, registry.getPlugin(row.id)))
    return [...builtins, ...installed]
  }

  async listCatalog(): Promise<PluginCatalogItem[]> {
    const registry = application.get('PluginRegistryService')
    const builtins: PluginCatalogItem[] = registry
      .listPlugins()
      .filter((summary) => summary.builtin)
      .map((summary) => ({
        ...summary,
        source: 'builtin',
        sourceUrl: null,
        display: {
          displayName: titleCaseId(summary.id)
        },
        skills: [],
        mcpServers: [],
        diagnostics: []
      }))
    const rows = pluginInstallationService.listAll()
    const installed = (await Promise.all(rows.map((row) => this.resolveCatalogItem(row)))).filter(
      (item): item is PluginCatalogItem => item !== null
    )
    return [...builtins, ...installed]
  }

  async previewInstall(input: PluginInstallSourceRequest, senderId: WindowId | null): Promise<PluginInstallPreview> {
    const previewId = randomUUID()
    const stagingDir = path.join(application.getPath('feature.plugins.staging'), previewId)

    try {
      const fetched = await fetchPluginSource(input, stagingDir)
      const parsed = await parsePluginPackage(fetched.packageRoot, { fallbackName: fetched.fallbackName })

      if (application.get('PluginRegistryService').isBuiltinPlugin(parsed.id)) {
        throw new IpcError(
          IpcErrorCode.VALIDATION_FAILED,
          `Plugin "${parsed.id}" conflicts with a built-in plugin and cannot be overridden`
        )
      }

      const invalidServerDiag = parsed.diagnostics.find((d) => d.code === 'SERVER_ENTRY_INVALID')
      if (invalidServerDiag) {
        throw new IpcError(IpcErrorCode.VALIDATION_FAILED, invalidServerDiag.message)
      }

      this.assertUniqueProjectedSkillFolders(parsed.id, parsed.skills)

      const digest = await computeDirectoryDigest(fetched.packageRoot)
      const existing = pluginInstallationService.getById(parsed.id)
      const isUpgrade = existing !== null
      const existingVersion = existing?.version ?? null

      const pending: PendingPreview = {
        previewId,
        senderId,
        createdAt: Date.now(),
        stagingDir,
        fetched,
        parsed,
        digest,
        isUpgrade,
        existingVersion
      }
      this.pendingPreviews.set(previewId, pending)

      const meta = toCatalogMetadata(parsed)
      return {
        previewId,
        pluginId: parsed.id,
        name: parsed.name,
        version: parsed.version,
        digest,
        source: fetched.sourceKind,
        sourceUrl: fetched.sourceUrl,
        manifestSource: parsed.manifestSource,
        isUpgrade,
        existingVersion,
        display: meta.display,
        skills: meta.skills,
        mcpServers: meta.mcpServers,
        diagnostics: meta.diagnostics
      }
    } catch (error) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      if (error instanceof IpcError) throw error
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, error instanceof Error ? error.message : String(error))
    }
  }

  async cancelInstall(previewId: string, senderId: WindowId | null): Promise<void> {
    const entry = this.pendingPreviews.get(previewId)
    if (!entry) return
    if (entry.senderId !== null && senderId !== null && entry.senderId !== senderId) {
      throw new IpcError(IpcErrorCode.FORBIDDEN_SENDER, 'Install preview belongs to a different window')
    }
    this.pendingPreviews.delete(previewId)
    await fs.promises.rm(entry.stagingDir, { recursive: true, force: true }).catch(() => {})
  }

  async confirmInstall(previewId: string, senderId: WindowId | null): Promise<PluginCatalogItem> {
    const entry = this.pendingPreviews.get(previewId)
    if (!entry) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Install preview was not found or has expired')
    }
    if (entry.senderId !== null && senderId !== null && entry.senderId !== senderId) {
      throw new IpcError(IpcErrorCode.FORBIDDEN_SENDER, 'Install preview belongs to a different window')
    }
    if (Date.now() - entry.createdAt > PREVIEW_TTL_MS) {
      this.pendingPreviews.delete(previewId)
      await fs.promises.rm(entry.stagingDir, { recursive: true, force: true }).catch(() => {})
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Install preview has expired; please preview again')
    }

    // Consume single-use preview token immediately
    this.pendingPreviews.delete(previewId)

    const pluginId = entry.parsed.id
    return this.getPluginLock(pluginId).runExclusive(async () => {
      try {
        if (application.get('PluginRegistryService').isBuiltinPlugin(pluginId)) {
          throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Plugin "${pluginId}" conflicts with a built-in plugin`)
        }

        // Verify staged package has not mutated since preview
        const currentDigest = await computeDirectoryDigest(entry.fetched.packageRoot)
        if (currentDigest !== entry.digest) {
          throw new IpcError(
            IpcErrorCode.VALIDATION_FAILED,
            'Staged plugin package changed since preview; please preview again'
          )
        }

        const packagesRoot = application.getPath('feature.plugins.packages')
        await fs.promises.mkdir(packagesRoot, { recursive: true })

        const finalPackageDir = application.getPath('feature.plugins.packages', pluginId)
        const finalDataDir = application.getPath('feature.plugins.data', pluginId)
        const tmpDest = `${finalPackageDir}.tmp-${randomUUID()}`
        const backupDir = `${finalPackageDir}.bak-${randomUUID()}`
        const previousRow = pluginInstallationService.getById(pluginId)
        const enabled = previousRow ? previousRow.installState === 'installed-enabled' : true
        let swapped = false
        let hasBackup = false
        let preparedSkills: PreparedPluginSkillsProjection | null = null
        let stagedMcp!: StagedPluginMcpProjection
        let savedRow!: ReturnType<typeof pluginInstallationService.upsertTx>
        let finalParsed!: Awaited<ReturnType<typeof parsePluginPackage>>

        try {
          await copyDirectoryRecursive(entry.fetched.packageRoot, tmpDest)

          if (await this.pathExists(finalPackageDir)) {
            await fs.promises.rename(finalPackageDir, backupDir)
            hasBackup = true
          }
          await fs.promises.rename(tmpDest, finalPackageDir)
          swapped = true

          // Re-parse against the final installed packagePath and pluginDataDir
          finalParsed = await parsePluginPackage(finalPackageDir, {
            pluginDataDir: finalDataDir,
            fallbackName: entry.fetched.fallbackName
          })

          const invalidServerDiag = finalParsed.diagnostics.find((d) => d.code === 'SERVER_ENTRY_INVALID')
          if (invalidServerDiag) {
            throw new IpcError(IpcErrorCode.VALIDATION_FAILED, invalidServerDiag.message)
          }

          this.assertUniqueProjectedSkillFolders(pluginId, finalParsed.skills)

          const stdioCwds = finalParsed.mcpServers.filter((s) => s.type === 'stdio').map((s) => s.cwd)
          if (stdioCwds.length > 0) {
            await this.ensurePluginStdioWorkingDirs(pluginId, stdioCwds)
          }

          preparedSkills = await preparePluginSkillsProjection(
            pluginId,
            finalParsed.skills,
            entry.fetched.sourceUrl,
            enabled
          )

          savedRow = application.get('DbService').withWriteTx((tx) => {
            stagedMcp = applyPluginMcpProjectionTx(tx, pluginId, finalParsed.mcpServers, enabled)
            return pluginInstallationService.upsertTx(tx, {
              id: pluginId,
              source: entry.fetched.sourceKind,
              sourceUrl: entry.fetched.sourceUrl,
              commitSha: entry.fetched.commitSha,
              version: finalParsed.version,
              digest: entry.digest,
              installState: enabled ? 'installed-enabled' : 'installed-disabled'
            })
          })
        } catch (error) {
          this.metadataCache.delete(pluginId)
          if (preparedSkills) {
            await preparedSkills.rollback().catch((rollbackError) => {
              logger.warn('Failed to roll back plugin skill projections', { pluginId, error: rollbackError })
            })
          }
          await fs.promises.rm(tmpDest, { recursive: true, force: true }).catch(() => {})
          if (swapped) {
            await fs.promises.rm(finalPackageDir, { recursive: true, force: true }).catch(() => {})
          }
          if (hasBackup && !(await this.pathExists(finalPackageDir))) {
            await fs.promises.rename(backupDir, finalPackageDir).catch(() => {})
          }
          throw error
        }

        // DB transaction committed above; run post-commit finalization without rolling back committed state.
        await preparedSkills.commit().catch((err) => {
          logger.warn('Failed to finalize plugin skill projection after install', { pluginId, error: err })
        })
        await finalizePluginMcpProjection(pluginId, stagedMcp, enabled).catch((err) => {
          logger.warn('Failed to finalize plugin MCP projection after install', { pluginId, error: err })
        })

        if (hasBackup) {
          await fs.promises.rm(backupDir, { recursive: true, force: true }).catch(() => {})
        }

        await this.syncInstalledServerRuntime(
          pluginId,
          finalParsed.version,
          finalPackageDir,
          enabled,
          finalParsed.serverRuntime
        )

        const metadata = toCatalogMetadata(finalParsed)
        this.metadataCache.set(pluginId, { digest: savedRow.digest, metadata })
        const liveSummary = application.get('PluginRegistryService').getPlugin(pluginId)
        const item = buildCatalogItem(savedRow, metadata, liveSummary)
        this.broadcastStateChanged(rowToDescriptorSummary(savedRow, liveSummary))
        logger.info('Installed plugin package', {
          pluginId,
          version: finalParsed.version,
          skills: finalParsed.skills.length,
          mcpServers: finalParsed.mcpServers.length,
          hasServerRuntime: Boolean(finalParsed.serverRuntime)
        })
        return item
      } finally {
        await fs.promises.rm(entry.stagingDir, { recursive: true, force: true }).catch(() => {})
      }
    })
  }

  async setEnabled(pluginId: string, enabled: boolean): Promise<PluginDescriptorSummary> {
    const registry = application.get('PluginRegistryService')
    if (registry.isBuiltinPlugin(pluginId) || !pluginInstallationService.getById(pluginId)) {
      if (registry.hasPlugin(pluginId)) {
        return enabled ? registry.enablePlugin(pluginId) : registry.disablePlugin(pluginId)
      }
    }

    return this.getPluginLock(pluginId).runExclusive(async () => {
      const existing = pluginInstallationService.getById(pluginId)
      if (!existing) {
        throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
      }

      const nextState = enabled ? 'installed-enabled' : 'installed-disabled'
      application.get('DbService').withWriteTx((tx) => {
        pluginInstallationService.setInstallStateTx(tx, pluginId, nextState)
      })

      await setPluginSkillsProjectionEnabled(pluginId, enabled)
      await setPluginMcpProjectionEnabled(pluginId, enabled)

      let liveSummary: PluginDescriptorSummary | undefined
      if (registry.hasPlugin(pluginId)) {
        liveSummary = enabled
          ? await registry.enablePlugin(pluginId, { activate: false, persistPreference: false, broadcast: false })
          : await registry.disablePlugin(pluginId, { persistPreference: false, broadcast: false })
      }

      const updated = pluginInstallationService.getById(pluginId) ?? { ...existing, installState: nextState }
      const summary = rowToDescriptorSummary(updated, liveSummary)
      this.broadcastStateChanged(summary)
      return summary
    })
  }

  clearCache(pluginId: string): void {
    const registry = application.get('PluginRegistryService')
    if (registry.hasPlugin(pluginId)) {
      registry.clearPluginCache(pluginId)
      return
    }
    const existing = pluginInstallationService.getById(pluginId)
    if (!existing) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    this.clearPersistedCacheEntries(pluginId)
    this.purgePluginDir('feature.plugins.cache', pluginId)
    this.broadcastStorageCleared(pluginId, 'cache')
  }

  async clearData(pluginId: string, options?: { readonly includeSecrets?: boolean }): Promise<void> {
    const registry = application.get('PluginRegistryService')
    if (
      (registry.isBuiltinPlugin(pluginId) || !pluginInstallationService.getById(pluginId)) &&
      registry.hasPlugin(pluginId)
    ) {
      await registry.clearPluginData(pluginId, options)
      return
    }
    await this.getPluginLock(pluginId).runExclusive(async () => {
      const existing = pluginInstallationService.getById(pluginId)
      if (!existing) {
        throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
      }
      const projectedMcps = mcpServerService.listBySourcePluginId(pluginId)
      const stdioServers = projectedMcps.filter((server) => server.type === 'stdio')
      const runtime = application.get('McpRuntimeService')
      if (stdioServers.length > 0) {
        await Promise.allSettled(stdioServers.map((server) => runtime.stopServer(server.id)))
      }

      if (registry.hasPlugin(pluginId)) {
        await registry.clearPluginData(pluginId, options)
      } else {
        this.clearPersistedCacheEntries(pluginId)
        pluginStorageService.purgeForPlugin(pluginId, { includeSecrets: options?.includeSecrets === true })
        this.purgePluginDir('feature.plugins.cache', pluginId)
        this.purgePluginDir('feature.plugins.data', pluginId)
        this.broadcastStorageCleared(pluginId, 'data')
      }

      if (stdioServers.length > 0) {
        await this.ensurePluginStdioWorkingDirs(
          pluginId,
          stdioServers.map((server) => server.cwd)
        )
      }
    })
  }

  async uninstall(pluginId: string): Promise<void> {
    const registry = application.get('PluginRegistryService')
    if (registry.isBuiltinPlugin(pluginId)) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Built-in plugin "${pluginId}" cannot be uninstalled`)
    }

    await this.getPluginLock(pluginId).runExclusive(async () => {
      const existing = pluginInstallationService.getById(pluginId)
      if (!existing) {
        throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
      }

      let uninstalledSummary: PluginDescriptorSummary | undefined
      if (registry.hasPlugin(pluginId)) {
        uninstalledSummary = await registry.uninstallPlugin(pluginId, {
          persistPreference: false,
          broadcast: false
        })
      }

      await removePluginSkillsProjection(pluginId)
      await removePluginMcpProjection(pluginId)

      this.clearPersistedCacheEntries(pluginId)
      pluginStorageService.purgeForPlugin(pluginId, { includeSecrets: true })
      this.purgePluginDir('feature.plugins.cache', pluginId)
      this.purgePluginDir('feature.plugins.data', pluginId)
      this.purgePluginDir('feature.plugins.packages', pluginId)

      application.get('DbService').withWriteTx((tx) => {
        pluginInstallationService.deleteByIdTx(tx, pluginId)
      })
      this.metadataCache.delete(pluginId)

      this.broadcastStateChanged(
        uninstalledSummary ?? {
          id: pluginId,
          version: existing.version ?? '0.0.0',
          builtin: false,
          installState: 'uninstalled',
          runtimeState: 'disposed',
          generation: 1
        }
      )
      logger.info('Uninstalled plugin package', { pluginId })
    })
  }

  private async resolveCatalogItem(row: PluginInstallationRow): Promise<PluginCatalogItem | null> {
    const liveSummary = application.get('PluginRegistryService').getPlugin(row.id)
    const cached = this.metadataCache.get(row.id)
    if (cached && cached.digest === row.digest) {
      return buildCatalogItem(row, cached.metadata, liveSummary)
    }

    // Serialize cold disk reads per plugin so in-flight swaps/rollbacks cannot poison metadataCache.
    return this.getPluginLock(row.id).runExclusive(async () => {
      const current = pluginInstallationService.getById(row.id)
      if (!current) return null

      const currentLiveSummary = application.get('PluginRegistryService').getPlugin(current.id)
      const cachedAfterLock = this.metadataCache.get(current.id)
      if (cachedAfterLock && cachedAfterLock.digest === current.digest) {
        return buildCatalogItem(current, cachedAfterLock.metadata, currentLiveSummary)
      }

      const packageDir = application.getPath('feature.plugins.packages', current.id)
      const dataDir = application.getPath('feature.plugins.data', current.id)
      try {
        const parsed = await parsePluginPackage(packageDir, { pluginDataDir: dataDir, fallbackName: current.id })
        const metadata = toCatalogMetadata(parsed)
        this.metadataCache.set(current.id, { digest: current.digest, metadata })
        return buildCatalogItem(current, metadata, currentLiveSummary)
      } catch (error) {
        logger.warn('Failed to parse installed plugin package metadata from disk', {
          pluginId: current.id,
          packageDir,
          error
        })
        return buildCatalogItem(
          current,
          {
            manifestSource: 'plugin.json',
            display: { displayName: titleCaseId(current.id) },
            skills: [],
            mcpServers: [],
            diagnostics: [
              {
                level: 'error',
                code: 'PACKAGE_UNREADABLE',
                message: error instanceof Error ? error.message : String(error)
              }
            ]
          },
          currentLiveSummary
        )
      }
    })
  }

  private async discoverInstalledServerPlugins(): Promise<void> {
    const rows = pluginInstallationService.listAll()
    for (const row of rows) {
      const registry = application.get('PluginRegistryService')
      if (registry.hasPlugin(row.id)) continue
      const packageDir = application.getPath('feature.plugins.packages', row.id)
      if (!(await this.pathExists(packageDir))) continue
      const dataDir = application.getPath('feature.plugins.data', row.id)
      try {
        const parsed = await parsePluginPackage(packageDir, { pluginDataDir: dataDir, fallbackName: row.id })
        this.metadataCache.set(row.id, { digest: row.digest, metadata: toCatalogMetadata(parsed) })
        if (!parsed.serverRuntime) continue
        await this.syncInstalledServerRuntime(
          row.id,
          parsed.version || row.version || '0.0.0',
          packageDir,
          row.installState === 'installed-enabled',
          parsed.serverRuntime
        )
      } catch (error) {
        logger.warn('Failed to discover installed server plugin on startup', {
          pluginId: row.id,
          packageDir,
          error
        })
      }
    }
  }

  private async syncInstalledServerRuntime(
    pluginId: string,
    version: string,
    packageDir: string,
    enabled: boolean,
    serverRuntime: ParsedPluginServerRuntime | undefined
  ): Promise<void> {
    const registry = application.get('PluginRegistryService')
    if (!serverRuntime) {
      if (registry.hasPlugin(pluginId) && !registry.isBuiltinPlugin(pluginId)) {
        await registry.unregisterPluginRuntime(pluginId)
      }
      return
    }

    const policy = buildSandboxedPolicy(pluginId, serverRuntime)
    const mode = serverRuntime.isolation === 'dedicated' ? 'sandbox-dedicated' : 'sandbox-bucket-1'
    if (registry.hasPlugin(pluginId)) {
      await registry.updatePlugin(pluginId, {
        version,
        policy,
        allowDisabled: true,
        activateIfDormant: false,
        target: {
          mode,
          pluginId,
          version,
          pluginRoot: packageDir,
          entryPath: serverRuntime.entryPath,
          policy
        }
      })
      return
    }

    await registry.registerSandboxedPlugin({
      id: pluginId,
      version,
      enabled,
      lazy: true,
      mode,
      pluginRoot: packageDir,
      entryPath: serverRuntime.entryPath,
      policy
    })
  }

  private assertUniqueProjectedSkillFolders(pluginId: string, skills: ParsedPluginPackage['skills']): void {
    const seen = new Map<string, string>()
    for (const skill of skills) {
      const desired = resolvePluginSkillFolderName(pluginId, skill.id)
      const key = normalizeFolderKey(desired)
      const prev = seen.get(key)
      if (prev !== undefined) {
        throw new IpcError(
          IpcErrorCode.VALIDATION_FAILED,
          `Plugin "${pluginId}" has colliding managed skill folder "${desired}" for "${prev}" and "${skill.id}"`
        )
      }
      seen.set(key, skill.id)
    }
  }

  private async ensurePluginStdioWorkingDirs(pluginId: string, cwds: readonly (string | undefined)[]): Promise<void> {
    const dataDir = path.resolve(application.getPath('feature.plugins.data', pluginId))
    await fs.promises.mkdir(dataDir, { recursive: true })
    for (const cwd of cwds) {
      if (cwd && isPathWithinAnyRoot(cwd, [dataDir])) {
        await fs.promises.mkdir(path.resolve(cwd), { recursive: true })
      }
    }
  }

  private getPluginLock(pluginId: string): Mutex {
    let lock = this.pluginLocks.get(pluginId)
    if (!lock) {
      lock = new Mutex()
      this.pluginLocks.set(pluginId, lock)
    }
    return lock
  }

  private async expirePendingPreviews(): Promise<void> {
    const now = Date.now()
    for (const [previewId, entry] of this.pendingPreviews.entries()) {
      if (now - entry.createdAt > PREVIEW_TTL_MS) {
        this.pendingPreviews.delete(previewId)
        await fs.promises.rm(entry.stagingDir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  private async pathExists(targetPath: string): Promise<boolean> {
    try {
      await fs.promises.lstat(targetPath)
      return true
    } catch {
      return false
    }
  }

  private clearPersistedCacheEntries(pluginId: string): void {
    const cacheService = application.get('CacheService')
    const all = { ...cacheService.getPersist('plugin.persist_cache') }
    if (!(pluginId in all)) return
    delete all[pluginId]
    cacheService.setPersist('plugin.persist_cache', all)
  }

  private purgePluginDir(
    pathKey: 'feature.plugins.cache' | 'feature.plugins.data' | 'feature.plugins.packages',
    pluginId: string
  ): void {
    if (!pluginId || pluginId.includes('..') || pluginId.includes('/') || pluginId.includes('\\')) return
    const root = path.resolve(application.getPath(pathKey))
    const targetDir = path.resolve(application.getPath(pathKey, pluginId))
    if (targetDir === root || !targetDir.startsWith(`${root}${path.sep}`)) return
    try {
      fs.rmSync(targetDir, { recursive: true, force: true })
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      logger.warn(`Failed to purge directory "${pathKey}" for plugin "${pluginId}"`, { error: err })
      throw new IpcError(IpcErrorCode.INTERNAL, `Failed to clear plugin directory "${targetDir}": ${err.message}`)
    }
  }

  private broadcastStateChanged(summary: PluginDescriptorSummary): void {
    application.get('IpcApiService').broadcast('plugin.state_changed', summary)
  }

  private broadcastStorageCleared(pluginId: string, scope: 'cache' | 'data'): void {
    application.get('IpcApiService').broadcast('plugin.storage_cleared', { pluginId, scope })
  }
}
