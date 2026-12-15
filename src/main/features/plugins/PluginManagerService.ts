import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { Mutex } from 'async-mutex'

import { application } from '@application'
import {
  PLUGIN_UNGATED_CAPABILITIES,
  type PluginDescriptorSummary,
  type PluginGrantPermission,
  type PluginGrantsSnapshot
} from '@cherrystudio/plugin-sdk'
import type { PluginInstallationRow } from '@data/db/schemas/pluginInstallation'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { type CapabilityGrant, type PluginPolicySnapshot } from '@main/services/plugins'
import { copyDirectoryRecursive } from '@main/utils/fileOperations'
import { normalizeFolderKey, resolvePluginSkillFolderName } from '@main/utils/skillNaming'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type {
  PluginCatalogGrants,
  PluginCatalogItem,
  PluginInstallPreview,
  PluginInstallSourceRequest
} from '@shared/ipc/schemas/plugin'
import type { WindowId } from '@shared/ipc/types'
import type {
  SkillImportSystemOptions,
  SkillInstallFromDirectoryOptions,
  SkillInstallFromZipOptions,
  SkillInstallOptions,
  SkillRemoteUpdateCheck
} from '@shared/types/skill'
import type { MarketplaceInstallResult, MarketplaceSkillDetail } from '@shared/types/skillMarketplace'

import { computeDirectoryDigest, isPathWithinAnyRoot } from './package/containment'
import { type ParsedPluginPackage, type ParsedPluginServerRuntime, parsePluginPackage } from './package/parser'
import { type FetchedPluginSource, fetchPluginArchiveBuffer, fetchPluginSource } from './package/sourceFetcher'
import { computeRequestedGrants, diffPluginGrants, parseStoredPluginGrants } from './pluginGrants'
import {
  applyPluginMcpProjectionTx,
  finalizePluginMcpProjection,
  removePluginMcpProjection,
  setPluginMcpProjectionEnabled,
  type StagedPluginMcpProjection
} from './projection/mcpProjector'
import {
  type PluginSkillProjectionOverride,
  type PreparedPluginSkillsProjection,
  preparePluginSkillsProjection,
  relinkPluginSkillsMirrors,
  removePluginSkillsProjection,
  setPluginSkillsProjectionEnabled
} from './projection/skillProjector'
import {
  applyLegacySkillRemoteUpdate,
  checkLegacySkillRemoteUpdate,
  importSystemSkill,
  installMarketplaceSkill,
  installRemoteSkill,
  installSkillFromDirectory,
  installSkillFromZip,
  installSubscriptionSkill
} from './skills/PluginSkillDistribution'

const logger = loggerService.withContext('PluginManagerService')

const PREVIEW_TTL_MS = 15 * 60 * 1000
const PREVIEW_SWEEP_INTERVAL_MS = 60 * 1000

export interface PluginInstallConfirmOptions {
  readonly approvePermissionExpansion?: boolean
  readonly approvedPermissions?: readonly PluginGrantPermission[]
  readonly approvedNetworkHosts?: readonly string[]
}

interface ResolvedPackageMetadata {
  readonly manifestSource: string
  readonly display: PluginCatalogItem['display']
  readonly skills: PluginCatalogItem['skills']
  readonly mcpServers: PluginCatalogItem['mcpServers']
  readonly serverRuntime?: ParsedPluginServerRuntime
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
  readonly previewedGrants: PluginGrantsSnapshot | null
}

function titleCaseId(id: string): string {
  return id
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

type PluginManifestFamily = 'mcp-package' | 'mcp-config' | 'skill-package' | 'plugin-manifest'

function getManifestFamily(manifestSource: string): PluginManifestFamily {
  if (manifestSource === 'manifest.json') return 'mcp-package'
  if (manifestSource === 'mcp.json' || manifestSource === '.mcp.json' || manifestSource === 'mcp_config.json') {
    return 'mcp-config'
  }
  if (manifestSource === 'SKILL.md' || manifestSource === 'skills-collection') return 'skill-package'
  return 'plugin-manifest'
}

function normalizeIdentityText(value?: string | null): string | undefined {
  const trimmed = value?.trim().toLowerCase()
  return trimmed ? trimmed : undefined
}

function normalizeIdentityUrl(rawUrl?: string | null): string | undefined {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    const protocol = parsed.protocol.toLowerCase()
    const host = parsed.host.toLowerCase()
    const pathname = parsed.pathname
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .toLowerCase()
    return `${protocol}//${host}${pathname}${parsed.search}`
  } catch {
    return trimmed
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .toLowerCase()
  }
}

function extractRemoteRepoIdentity(sourceUrl?: string | null): string | undefined {
  const trimmed = sourceUrl?.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.hostname.toLowerCase() === 'github.com') {
      const segments = parsed.pathname.split('/').filter(Boolean)
      if (segments.length >= 2) {
        const owner = segments[0].toLowerCase()
        const repo = segments[1].replace(/\.git$/i, '').toLowerCase()
        let subpath: string | undefined
        if (segments[2] === 'tree' && segments.length > 4) {
          subpath = segments.slice(4).join('/').replace(/\/+$/, '').toLowerCase()
        } else if (segments[2] === 'blob' && segments.length >= 5) {
          const dirs = segments.slice(4, -1).join('/').replace(/\/+$/, '').toLowerCase()
          if (dirs) subpath = dirs
        }
        return subpath ? `github:${owner}/${repo}/${subpath}` : `github:${owner}/${repo}`
      }
    }
  } catch {
    // Fall back to general URL normalization
  }
  return normalizeIdentityUrl(trimmed)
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
    ...(parsed.serverRuntime ? { serverRuntime: parsed.serverRuntime } : {}),
    diagnostics: parsed.diagnostics.map((d) => ({
      level: d.level,
      code: d.code,
      message: d.message,
      ...(d.path ? { path: d.path } : {})
    }))
  }
}

function resolveCatalogGrants(
  pluginId: string,
  serverRuntime: ParsedPluginServerRuntime,
  storedGrantsJson: unknown
): PluginCatalogGrants {
  const parsed = parseStoredPluginGrants(storedGrantsJson)
  if (parsed.invalid) {
    logger.warn('Stored plugin grants failed schema validation; failing closed to empty grants', { pluginId })
  } else if (parsed.droppedPermissions.length > 0) {
    logger.warn('Dropped unsupported stored permission(s) from plugin grants', {
      pluginId,
      droppedPermissions: parsed.droppedPermissions
    })
  }

  const diff = diffPluginGrants(computeRequestedGrants(serverRuntime), parsed.grants)
  return {
    grantedPermissions: [...diff.grantedPermissions],
    pendingPermissions: [...diff.pendingPermissions],
    grantedNetworkHosts: [...diff.grantedNetworkHosts],
    pendingNetworkHosts: [...diff.pendingNetworkHosts],
    grantedVersion: diff.grantedVersion
  }
}

function buildSandboxedPolicy(
  pluginId: string,
  serverRuntime: ParsedPluginServerRuntime,
  storedGrantsJson: unknown
): PluginPolicySnapshot {
  const effective = resolveCatalogGrants(pluginId, serverRuntime, storedGrantsJson)
  const capabilityGrants: CapabilityGrant[] = [...PLUGIN_UNGATED_CAPABILITIES, ...effective.grantedPermissions]
  const networkGrants = effective.grantedNetworkHosts.map((host) => ({
    kind: 'manifest-host' as const,
    host
  }))

  return {
    capabilityGrants,
    networkGrants
  }
}

function resolveConfirmedGrants(
  serverRuntime: ParsedPluginServerRuntime | undefined,
  version: string,
  previousRow: PluginInstallationRow | null,
  options?: PluginInstallConfirmOptions
): { readonly grants: PluginGrantsSnapshot | null; readonly narrowed: boolean } {
  if (!serverRuntime) {
    return { grants: null, narrowed: Boolean(previousRow?.grantsJson) }
  }

  const requested = computeRequestedGrants(serverRuntime)
  const approvedPermSet = options?.approvedPermissions ? new Set(options.approvedPermissions) : null
  const approvedHostSet = options?.approvedNetworkHosts ? new Set(options.approvedNetworkHosts) : null

  if (!previousRow) {
    // Fail closed on fresh install unless an explicit approval selection is provided.
    const permissions = approvedPermSet ? requested.permissions.filter((p) => approvedPermSet.has(p)) : []
    const networkHosts = approvedHostSet ? requested.networkHosts.filter((h) => approvedHostSet.has(h)) : []
    return {
      grants: {
        schemaVersion: 1,
        permissions,
        networkHosts,
        grantedVersion: version
      },
      narrowed: false
    }
  }

  const prevStored = parseStoredPluginGrants(previousRow.grantsJson)
  const prevPerms = new Set(prevStored.grants?.permissions ?? [])
  const prevHosts = new Set(prevStored.grants?.networkHosts ?? [])

  // Upgrade guard: never silently grant newly added permissions or hosts unless explicitly approved.
  const expandAll = options?.approvePermissionExpansion === true
  const permissions = approvedPermSet
    ? requested.permissions.filter((p) => approvedPermSet.has(p))
    : expandAll
      ? [...requested.permissions]
      : requested.permissions.filter((p) => prevPerms.has(p))
  const networkHosts = approvedHostSet
    ? requested.networkHosts.filter((h) => approvedHostSet.has(h))
    : expandAll
      ? [...requested.networkHosts]
      : requested.networkHosts.filter((h) => prevHosts.has(h))

  const nextPermSet = new Set(permissions)
  const nextHostSet = new Set(networkHosts)
  const narrowed = [...prevPerms].some((p) => !nextPermSet.has(p)) || [...prevHosts].some((h) => !nextHostSet.has(h))

  const expanded = [...nextPermSet].some((p) => !prevPerms.has(p)) || [...nextHostSet].some((h) => !prevHosts.has(h))
  const grantedVersion = expanded || !prevStored.grants ? version : prevStored.grants.grantedVersion

  return {
    grants: {
      schemaVersion: 1,
      permissions,
      networkHosts,
      grantedVersion
    },
    narrowed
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
  const grants = metadata.serverRuntime
    ? resolveCatalogGrants(row.id, metadata.serverRuntime, row.grantsJson)
    : undefined
  return {
    ...summary,
    source,
    sourceUrl: row.sourceUrl,
    manifestSource: metadata.manifestSource,
    display: metadata.display,
    skills: metadata.skills,
    mcpServers: metadata.mcpServers,
    ...(grants ? { grants } : {}),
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
  private readonly marketplaceInstalls = new Map<string, Promise<MarketplaceInstallResult>>()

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
      return await this.buildPreviewFromFetched(previewId, stagingDir, fetched, senderId)
    } catch (error) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      if (error instanceof IpcError) throw error
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, error instanceof Error ? error.message : String(error))
    }
  }

  async previewInstallArchiveBuffer(
    buffer: ArrayBuffer,
    fileName: string,
    senderId: WindowId | null
  ): Promise<PluginInstallPreview> {
    const previewId = randomUUID()
    const stagingDir = path.join(application.getPath('feature.plugins.staging'), previewId)

    try {
      const fetched = await fetchPluginArchiveBuffer(buffer, fileName, stagingDir)
      return await this.buildPreviewFromFetched(previewId, stagingDir, fetched, senderId)
    } catch (error) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      if (error instanceof IpcError) throw error
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, error instanceof Error ? error.message : String(error))
    }
  }

  private async buildPreviewFromFetched(
    previewId: string,
    stagingDir: string,
    fetched: FetchedPluginSource,
    senderId: WindowId | null
  ): Promise<PluginInstallPreview> {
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
    if (existing) {
      await this.assertCompatibleUpgradeIdentity(existing, parsed, fetched)
    }
    const isUpgrade = existing !== null
    const existingVersion = existing?.version ?? null
    const existingGrants = existing ? parseStoredPluginGrants(existing.grantsJson).grants : null

    const pending: PendingPreview = {
      previewId,
      senderId,
      createdAt: Date.now(),
      stagingDir,
      fetched,
      parsed,
      digest,
      isUpgrade,
      existingVersion,
      previewedGrants: existingGrants
    }
    this.pendingPreviews.set(previewId, pending)

    const meta = toCatalogMetadata(parsed)
    let serverGrants: PluginInstallPreview['serverGrants']
    if (parsed.serverRuntime) {
      const requested = computeRequestedGrants(parsed.serverRuntime)
      const diff = diffPluginGrants(requested, existingGrants)
      serverGrants = {
        requestedPermissions: [...requested.permissions],
        requestedNetworkHosts: [...requested.networkHosts],
        addedPermissions: existing ? [...diff.pendingPermissions] : [...requested.permissions],
        addedNetworkHosts: existing ? [...diff.pendingNetworkHosts] : [...requested.networkHosts]
      }
    }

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
      ...(serverGrants ? { serverGrants } : {}),
      diagnostics: meta.diagnostics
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

  async confirmInstall(
    previewId: string,
    senderId: WindowId | null,
    options?: PluginInstallConfirmOptions
  ): Promise<PluginCatalogItem> {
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

    try {
      const { catalogItem } = await this.commitStagedPackage({
        parsed: entry.parsed,
        fetched: entry.fetched,
        digest: entry.digest,
        verifyStagedDigest: true,
        isUpgrade: entry.isUpgrade,
        previewedGrants: entry.previewedGrants,
        senderId,
        grantOptions: options
      })
      return catalogItem
    } finally {
      await fs.promises.rm(entry.stagingDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async installRemoteSkill(options: SkillInstallOptions): Promise<InstalledSkill> {
    return installRemoteSkill(this, options)
  }

  async installSkillFromZip(options: SkillInstallFromZipOptions): Promise<InstalledSkill> {
    return installSkillFromZip(this, options)
  }

  async installSkillFromDirectory(options: SkillInstallFromDirectoryOptions): Promise<InstalledSkill> {
    return installSkillFromDirectory(this, options)
  }

  async importSystemSkill(options: SkillImportSystemOptions): Promise<InstalledSkill> {
    return importSystemSkill(this, options)
  }

  installMarketplaceSkill(id: string): Promise<MarketplaceInstallResult> {
    const pending = this.marketplaceInstalls.get(id)
    if (pending) return pending
    const task = installMarketplaceSkill(this, id).finally(() => {
      if (this.marketplaceInstalls.get(id) === task) {
        this.marketplaceInstalls.delete(id)
      }
    })
    this.marketplaceInstalls.set(id, task)
    return task
  }

  async installSubscriptionSkill(skill: MarketplaceSkillDetail): Promise<MarketplaceInstallResult> {
    return installSubscriptionSkill(this, skill)
  }

  async checkLegacySkillRemoteUpdate(skillId: string): Promise<SkillRemoteUpdateCheck> {
    return checkLegacySkillRemoteUpdate(skillId)
  }

  async applyLegacySkillRemoteUpdate(options: {
    skillId: string
    revision: string
    overwriteLocalChanges: boolean
  }): Promise<InstalledSkill> {
    return applyLegacySkillRemoteUpdate(options)
  }

  /**
   * Direct non-interactive package installation for approved agent tool calls and
   * unified source-specific skill installers (bypasses interactive preview/confirm).
   */
  async installPackageDirect(
    input: PluginInstallSourceRequest,
    options?: {
      readonly pluginIdOverride?: string
      readonly displayNameOverride?: string
      readonly skillOverrides?: ReadonlyMap<string, PluginSkillProjectionOverride>
    }
  ): Promise<PluginCatalogItem> {
    const stagingDir = path.join(application.getPath('feature.plugins.staging'), `direct-${randomUUID()}`)
    try {
      const fetched = await fetchPluginSource(input, stagingDir)
      const { catalogItem } = await this.installStagedDirectoryDirect({
        fetched,
        pluginIdOverride: options?.pluginIdOverride,
        displayNameOverride: options?.displayNameOverride,
        skillOverrides: options?.skillOverrides
      })
      return catalogItem
    } catch (error) {
      if (error instanceof IpcError) throw error
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, error instanceof Error ? error.message : String(error))
    } finally {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * Commit an already-staged package tree through the unified plugin pipeline and return
   * both the plugin catalog entry and its projected skill rows.
   */
  async installStagedDirectoryDirect(options: {
    readonly fetched: FetchedPluginSource
    readonly pluginIdOverride?: string
    readonly displayNameOverride?: string
    readonly skillOverrides?: ReadonlyMap<string, PluginSkillProjectionOverride>
    readonly parseMode?: 'auto' | 'skills-only'
    readonly minProjectedSkills?: number
  }): Promise<{ catalogItem: PluginCatalogItem; projectedSkills: readonly InstalledSkill[] }> {
    const parsed = await parsePluginPackage(options.fetched.packageRoot, {
      fallbackName: options.fetched.fallbackName,
      pluginIdOverride: options.pluginIdOverride,
      displayNameOverride: options.displayNameOverride,
      parseMode: options.parseMode
    })
    if (options.minProjectedSkills !== undefined && parsed.skills.length < options.minProjectedSkills) {
      throw new IpcError(
        IpcErrorCode.VALIDATION_FAILED,
        `Plugin "${parsed.id}" expected at least ${options.minProjectedSkills} skill(s), but parsed ${parsed.skills.length}`
      )
    }
    this.assertUniqueProjectedSkillFolders(parsed.id, parsed.skills)
    const digest = await computeDirectoryDigest(options.fetched.packageRoot)
    return this.commitStagedPackage({
      parsed,
      fetched: options.fetched,
      digest,
      pluginIdOverride: options.pluginIdOverride,
      displayNameOverride: options.displayNameOverride,
      skillOverrides: options.skillOverrides,
      parseMode: options.parseMode,
      minProjectedSkills: options.minProjectedSkills
    })
  }

  private async commitStagedPackage(params: {
    readonly parsed: ParsedPluginPackage
    readonly fetched: FetchedPluginSource
    readonly digest: string
    readonly pluginIdOverride?: string
    readonly displayNameOverride?: string
    readonly skillOverrides?: ReadonlyMap<string, PluginSkillProjectionOverride>
    readonly parseMode?: 'auto' | 'skills-only'
    readonly minProjectedSkills?: number
    readonly verifyStagedDigest?: boolean
    readonly isUpgrade?: boolean
    readonly previewedGrants?: PluginGrantsSnapshot | null
    readonly senderId?: WindowId | null
    readonly grantOptions?: PluginInstallConfirmOptions
  }): Promise<{ catalogItem: PluginCatalogItem; projectedSkills: readonly InstalledSkill[] }> {
    const pluginId = params.parsed.id
    return this.getPluginLock(pluginId).runExclusive(async () => {
      const registry = application.get('PluginRegistryService')
      if (registry.isBuiltinPlugin(pluginId)) {
        throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Plugin "${pluginId}" conflicts with a built-in plugin`)
      }
      const prevTarget = registry.getPluginTarget(pluginId)

      if (params.verifyStagedDigest) {
        const currentDigest = await computeDirectoryDigest(params.fetched.packageRoot)
        if (currentDigest !== params.digest) {
          throw new IpcError(
            IpcErrorCode.VALIDATION_FAILED,
            'Staged plugin package changed since preview; please preview again'
          )
        }
      }

      const packagesRoot = application.getPath('feature.plugins.packages')
      await fs.promises.mkdir(packagesRoot, { recursive: true })

      const finalPackageDir = application.getPath('feature.plugins.packages', pluginId)
      const finalDataDir = application.getPath('feature.plugins.data', pluginId)
      const tmpDest = `${finalPackageDir}.tmp-${randomUUID()}`
      const backupDir = `${finalPackageDir}.bak-${randomUUID()}`
      const previousRow = pluginInstallationService.getById(pluginId)
      if (previousRow) {
        if (params.isUpgrade === false) {
          throw new IpcError(
            IpcErrorCode.VALIDATION_FAILED,
            `Plugin "${pluginId}" was installed after preview; please preview again to confirm upgrade`
          )
        }
        if (params.verifyStagedDigest) {
          await this.assertCompatibleUpgradeIdentity(previousRow, params.parsed, params.fetched)
        }
      }
      const enabled = previousRow ? previousRow.installState === 'installed-enabled' : true
      let swapped = false
      let hasBackup = false
      let runtimeSynced = false
      let preparedSkills: PreparedPluginSkillsProjection | null = null
      let stagedMcp!: StagedPluginMcpProjection
      let savedRow!: ReturnType<typeof pluginInstallationService.upsertTx>
      let finalParsed!: Awaited<ReturnType<typeof parsePluginPackage>>
      let grantsNarrowed = false
      let candidateRuntime: { readonly runtimeRoot: string; readonly revisionId: string } | null = null
      let stagedCandidateGen: number | undefined

      try {
        await copyDirectoryRecursive(params.fetched.packageRoot, tmpDest)

        if (await this.pathExists(finalPackageDir)) {
          await fs.promises.rename(finalPackageDir, backupDir)
          hasBackup = true
        }
        await fs.promises.rename(tmpDest, finalPackageDir)
        swapped = true

        // Re-parse against the final installed packagePath and pluginDataDir
        finalParsed = await parsePluginPackage(finalPackageDir, {
          pluginDataDir: finalDataDir,
          fallbackName: params.fetched.fallbackName,
          pluginIdOverride: params.pluginIdOverride,
          displayNameOverride: params.displayNameOverride,
          parseMode: params.parseMode
        })

        const invalidServerDiag = finalParsed.diagnostics.find((d) => d.code === 'SERVER_ENTRY_INVALID')
        if (invalidServerDiag) {
          throw new IpcError(IpcErrorCode.VALIDATION_FAILED, invalidServerDiag.message)
        }

        if (previousRow && finalParsed.rejectedMcpServerKeys && finalParsed.rejectedMcpServerKeys.length > 0) {
          const rejectedKeys = new Set(finalParsed.rejectedMcpServerKeys)
          const existingMcpComponents = pluginComponentService.listByPluginAndKind(pluginId, 'mcp')
          const rejectedRefs = new Set(finalParsed.rejectedMcpServerKeys.map((key) => `plugin:${pluginId}:${key}`))
          const existingServers = mcpServerService.listBySourcePluginId(pluginId)
          const hitsRejectedKey =
            existingMcpComponents.some((component) => rejectedKeys.has(component.componentKey)) ||
            existingServers.some((server) => server.reference && rejectedRefs.has(server.reference))
          if (hitsRejectedKey) {
            throw new IpcError(
              IpcErrorCode.VALIDATION_FAILED,
              `Upgrade rejected for plugin "${pluginId}": replacement MCP server configuration failed validation`
            )
          }
        }

        if (params.minProjectedSkills !== undefined && finalParsed.skills.length < params.minProjectedSkills) {
          throw new IpcError(
            IpcErrorCode.VALIDATION_FAILED,
            `Plugin "${pluginId}" expected at least ${params.minProjectedSkills} skill(s), but parsed ${finalParsed.skills.length}`
          )
        }

        this.assertUniqueProjectedSkillFolders(pluginId, finalParsed.skills)

        const stdioCwds = finalParsed.mcpServers.filter((s) => s.type === 'stdio').map((s) => s.cwd)
        if (stdioCwds.length > 0) {
          await this.ensurePluginStdioWorkingDirs(pluginId, stdioCwds)
        }

        preparedSkills = await preparePluginSkillsProjection(
          pluginId,
          finalParsed.skills,
          params.fetched.sourceUrl,
          enabled,
          params.skillOverrides,
          { deferRollbackMirrorRelink: true }
        )

        if (
          params.minProjectedSkills !== undefined &&
          preparedSkills.projectedSkills.length < params.minProjectedSkills
        ) {
          throw new IpcError(
            IpcErrorCode.VALIDATION_FAILED,
            `Plugin "${pluginId}" expected at least ${params.minProjectedSkills} projected skill(s), but projected ${preparedSkills.projectedSkills.length}`
          )
        }

        const resolvedGrants = resolveConfirmedGrants(
          finalParsed.serverRuntime,
          finalParsed.version,
          previousRow,
          params.grantOptions
        )
        grantsNarrowed = resolvedGrants.narrowed

        if (params.previewedGrants && resolvedGrants.grants) {
          const currentPrevGrants = previousRow ? parseStoredPluginGrants(previousRow.grantsJson).grants : null
          const currentPrevPerms = new Set(currentPrevGrants?.permissions ?? [])
          const currentPrevHosts = new Set(currentPrevGrants?.networkHosts ?? [])
          const nextPermSet = new Set(resolvedGrants.grants.permissions)
          const nextHostSet = new Set(resolvedGrants.grants.networkHosts)
          const reapprovedRevokedPerm = params.previewedGrants.permissions.some(
            (p) => !currentPrevPerms.has(p) && nextPermSet.has(p)
          )
          const reapprovedRevokedHost = params.previewedGrants.networkHosts.some(
            (h) => !currentPrevHosts.has(h) && nextHostSet.has(h)
          )
          if (reapprovedRevokedPerm || reapprovedRevokedHost) {
            throw new IpcError(
              IpcErrorCode.VALIDATION_FAILED,
              'Plugin grants changed since preview; please preview again'
            )
          }
        }

        if (finalParsed.serverRuntime) {
          candidateRuntime = await this.materializeRuntimeRevision(pluginId, finalPackageDir, params.digest)
        }

        // Validate/cutover candidate server runtime before DB commit so failed live activation rolls back cleanly.
        await this.syncInstalledServerRuntime(
          pluginId,
          finalParsed.version,
          candidateRuntime?.runtimeRoot ?? finalPackageDir,
          enabled,
          finalParsed.serverRuntime,
          resolvedGrants.grants,
          {
            revisionId: candidateRuntime?.revisionId,
            revokeImmediate: grantsNarrowed,
            throwOnFailure: Boolean(previousRow),
            isReplacement: Boolean(previousRow),
            deferStagedCommit: Boolean(previousRow),
            holdUpdatingOnFailure: Boolean(previousRow),
            onCandidateGeneration: (gen) => {
              stagedCandidateGen = gen
            }
          }
        )
        runtimeSynced = true

        savedRow = application.get('DbService').withWriteTx((tx) => {
          const row = pluginInstallationService.upsertTx(tx, {
            id: pluginId,
            source: params.fetched.sourceKind,
            sourceUrl: params.fetched.sourceUrl,
            commitSha: params.fetched.commitSha,
            version: finalParsed.version,
            digest: params.digest,
            installState: enabled ? 'installed-enabled' : 'installed-disabled',
            installMode: params.parseMode === 'skills-only' ? 'skills-only' : 'auto',
            grantsJson: resolvedGrants.grants
          })
          pluginComponentService.syncKindTx(tx, pluginId, 'skill', preparedSkills!.componentEntries)
          stagedMcp = applyPluginMcpProjectionTx(tx, pluginId, finalParsed.mcpServers, enabled, {
            preserveServerKeys: finalParsed.rejectedMcpServerKeys
          })
          if (stagedCandidateGen !== undefined) {
            registry.commitStagedWritesTx(tx, pluginId, stagedCandidateGen)
          }
          return row
        })

        if (stagedCandidateGen !== undefined) {
          registry.flushStagedPersistCache(pluginId, stagedCandidateGen)
        }
        await this.pruneUnusedRuntimeRevisions(pluginId).catch(() => {})
      } catch (error) {
        if (stagedCandidateGen !== undefined) {
          registry.discardStagedWrites(pluginId, stagedCandidateGen)
        }
        this.metadataCache.delete(pluginId)
        await fs.promises.rm(tmpDest, { recursive: true, force: true }).catch(() => {})
        if (swapped) {
          await fs.promises.rm(finalPackageDir, { recursive: true, force: true }).catch(() => {})
        }
        if (hasBackup && !(await this.pathExists(finalPackageDir))) {
          await fs.promises.rename(backupDir, finalPackageDir).catch(() => {})
        }
        if (runtimeSynced || grantsNarrowed) {
          if (previousRow && (await this.pathExists(finalPackageDir))) {
            try {
              const prevParsed = await this.parseInstalledPackage(pluginId, finalPackageDir, finalDataDir, previousRow)
              let restoredRoot = finalPackageDir
              let restoredRevisionId: string | undefined
              if (prevParsed.serverRuntime) {
                if (
                  prevTarget &&
                  prevTarget.mode !== 'in-process' &&
                  prevTarget.pluginRoot &&
                  (await this.pathExists(prevTarget.pluginRoot))
                ) {
                  restoredRoot = prevTarget.pluginRoot
                  restoredRevisionId = prevTarget.revisionId
                } else {
                  const rev = await this.materializeRuntimeRevision(pluginId, finalPackageDir, previousRow.digest)
                  restoredRoot = rev.runtimeRoot
                  restoredRevisionId = rev.revisionId
                }
              }
              await this.syncInstalledServerRuntime(
                pluginId,
                previousRow.version ?? prevParsed.version,
                restoredRoot,
                previousRow.installState === 'installed-enabled',
                prevParsed.serverRuntime,
                previousRow.grantsJson,
                {
                  revisionId: restoredRevisionId,
                  revokeImmediate: true,
                  isReplacement: runtimeSynced
                }
              )
            } catch (revertError) {
              logger.warn('Failed to restore previous server plugin runtime on rollback', {
                pluginId,
                error: revertError
              })
            }
          } else if (!previousRow && runtimeSynced) {
            await this.syncInstalledServerRuntime(pluginId, '0.0.0', finalPackageDir, false, undefined, null).catch(
              () => {}
            )
          }
        }
        if (preparedSkills) {
          await preparedSkills.rollback().catch((rollbackError) => {
            logger.warn('Failed to roll back plugin skill projections', { pluginId, error: rollbackError })
          })
          await relinkPluginSkillsMirrors(pluginId).catch((relinkError) => {
            logger.warn('Failed to rebuild plugin skill mirrors after rollback', { pluginId, error: relinkError })
          })
        }
        if (previousRow) {
          registry.finishReplacementRollback(
            pluginId,
            previousRow.installState === 'installed-enabled' ? 'installed-enabled' : 'installed-disabled'
          )
        }
        if (candidateRuntime) {
          await this.pruneUnusedRuntimeRevisions(pluginId).catch(() => {})
        }
        throw error
      }

      // DB transaction committed above; run post-commit finalization without rolling back committed state.
      await preparedSkills.commit().catch((err) => {
        logger.warn('Failed to finalize plugin skill projection after install', { pluginId, error: err })
      })
      await finalizePluginMcpProjection(pluginId, stagedMcp, enabled, params.senderId).catch((err) => {
        logger.warn('Failed to finalize plugin MCP projection after install', { pluginId, error: err })
      })

      if (hasBackup) {
        await fs.promises.rm(backupDir, { recursive: true, force: true }).catch(() => {})
      }

      const metadata = toCatalogMetadata(finalParsed)
      this.metadataCache.set(pluginId, { digest: savedRow.digest, metadata })
      const liveSummary = application.get('PluginRegistryService').getPlugin(pluginId)
      const catalogItem = buildCatalogItem(savedRow, this.hydrateProjectedIds(pluginId, metadata), liveSummary)
      this.broadcastStateChanged(rowToDescriptorSummary(savedRow, liveSummary))
      logger.info('Installed plugin package', {
        pluginId,
        version: finalParsed.version,
        skills: finalParsed.skills.length,
        mcpServers: finalParsed.mcpServers.length
      })
      return { catalogItem, projectedSkills: preparedSkills.projectedSkills }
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

      let liveSummary: PluginDescriptorSummary | undefined
      if (!enabled && registry.hasPlugin(pluginId)) {
        // Fence active server runtime before awaiting slow projection teardowns.
        liveSummary = await registry.disablePlugin(pluginId, { persistPreference: false, broadcast: false })
      }

      await setPluginSkillsProjectionEnabled(pluginId, enabled)
      await setPluginMcpProjectionEnabled(pluginId, enabled)

      if (enabled && registry.hasPlugin(pluginId)) {
        liveSummary = await registry.enablePlugin(pluginId, {
          activate: false,
          persistPreference: false,
          broadcast: false
        })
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

  async retryPlugin(pluginId: string): Promise<PluginDescriptorSummary> {
    const summary = await application.get('PluginRegistryService').retryPlugin(pluginId)
    const existing = pluginInstallationService.getById(pluginId)
    return existing ? rowToDescriptorSummary(existing, summary) : summary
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
      await fs.promises.rm(this.getPluginRevisionsRoot(pluginId), { recursive: true, force: true }).catch(() => {})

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

  async setGrants(
    pluginId: string,
    input: { readonly permissions: readonly PluginGrantPermission[]; readonly networkHosts?: readonly string[] }
  ): Promise<PluginCatalogGrants> {
    return this.getPluginLock(pluginId).runExclusive(async () => {
      const { row, serverRuntime, packageDir } = await this.requireInstalledServerRuntime(pluginId)
      const requested = computeRequestedGrants(serverRuntime)
      const reqPermSet = new Set(requested.permissions)
      const reqHostSet = new Set(requested.networkHosts)

      const prevStored = parseStoredPluginGrants(row.grantsJson)
      const prevPerms = new Set(prevStored.grants?.permissions ?? [])
      const prevHosts = new Set(prevStored.grants?.networkHosts ?? [])

      const nextPerms = [...new Set(input.permissions)].filter((p) => reqPermSet.has(p)).sort()
      const nextHosts =
        input.networkHosts !== undefined
          ? [...new Set(input.networkHosts.map((h) => h.trim().toLowerCase()))].filter((h) => reqHostSet.has(h)).sort()
          : [...requested.networkHosts].filter((h) => prevHosts.has(h)).sort()

      const nextPermSet = new Set(nextPerms)
      const nextHostSet = new Set(nextHosts)
      const narrowed =
        [...prevPerms].some((p) => !nextPermSet.has(p)) || [...prevHosts].some((h) => !nextHostSet.has(h))

      const snapshot: PluginGrantsSnapshot = {
        schemaVersion: 1,
        permissions: nextPerms,
        networkHosts: nextHosts,
        grantedVersion: row.version ?? prevStored.grants?.grantedVersion ?? '0.0.0'
      }

      const updated = application
        .get('DbService')
        .withWriteTx((tx) => pluginInstallationService.setGrantsTx(tx, pluginId, snapshot))
      const { runtimeRoot, revisionId } = await this.resolveOrMaterializeRevision(pluginId, packageDir, updated.digest)
      await this.syncInstalledServerRuntime(
        pluginId,
        updated.version ?? snapshot.grantedVersion,
        runtimeRoot,
        updated.installState === 'installed-enabled',
        serverRuntime,
        updated.grantsJson,
        { revisionId, revokeImmediate: narrowed, isReplacement: false }
      )
      await this.pruneUnusedRuntimeRevisions(pluginId).catch(() => {})
      return resolveCatalogGrants(pluginId, serverRuntime, updated.grantsJson)
    })
  }

  async revokeGrants(
    pluginId: string,
    input: { readonly permissions?: readonly PluginGrantPermission[]; readonly networkHosts?: readonly string[] }
  ): Promise<PluginCatalogGrants> {
    return this.getPluginLock(pluginId).runExclusive(async () => {
      const { row, serverRuntime, packageDir } = await this.requireInstalledServerRuntime(pluginId)
      const prevStored = parseStoredPluginGrants(row.grantsJson).grants
      const revokePerms = new Set(input.permissions ?? [])
      const revokeHosts = new Set((input.networkHosts ?? []).map((h) => h.trim().toLowerCase()))

      const prevPerms = prevStored?.permissions ?? []
      const prevHosts = prevStored?.networkHosts ?? []
      const nextPerms = prevPerms.filter((p) => !revokePerms.has(p))
      const nextHosts = prevHosts.filter((h) => !revokeHosts.has(h))
      const narrowed = nextPerms.length < prevPerms.length || nextHosts.length < prevHosts.length

      const snapshot: PluginGrantsSnapshot = {
        schemaVersion: 1,
        permissions: nextPerms,
        networkHosts: nextHosts,
        grantedVersion: prevStored?.grantedVersion ?? row.version ?? '0.0.0'
      }

      const updated = application
        .get('DbService')
        .withWriteTx((tx) => pluginInstallationService.setGrantsTx(tx, pluginId, snapshot))
      const { runtimeRoot, revisionId } = await this.resolveOrMaterializeRevision(pluginId, packageDir, updated.digest)
      await this.syncInstalledServerRuntime(
        pluginId,
        updated.version ?? snapshot.grantedVersion,
        runtimeRoot,
        updated.installState === 'installed-enabled',
        serverRuntime,
        updated.grantsJson,
        { revisionId, revokeImmediate: narrowed, isReplacement: false }
      )
      await this.pruneUnusedRuntimeRevisions(pluginId).catch(() => {})
      return resolveCatalogGrants(pluginId, serverRuntime, updated.grantsJson)
    })
  }

  private async requireInstalledServerRuntime(pluginId: string): Promise<{
    readonly row: PluginInstallationRow
    readonly serverRuntime: ParsedPluginServerRuntime
    readonly packageDir: string
  }> {
    const registry = application.get('PluginRegistryService')
    if (registry.isBuiltinPlugin(pluginId)) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Built-in plugin "${pluginId}" does not use external grants`)
    }
    const row = pluginInstallationService.getById(pluginId)
    if (!row) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    const packageDir = application.getPath('feature.plugins.packages', pluginId)
    const cached = this.metadataCache.get(pluginId)
    let serverRuntime = cached && cached.digest === row.digest ? cached.metadata.serverRuntime : undefined
    if (!serverRuntime && (await this.pathExists(packageDir))) {
      const dataDir = application.getPath('feature.plugins.data', pluginId)
      const parsed = await this.parseInstalledPackage(pluginId, packageDir, dataDir, row)
      this.metadataCache.set(pluginId, { digest: row.digest, metadata: toCatalogMetadata(parsed) })
      serverRuntime = parsed.serverRuntime
    }
    if (!serverRuntime) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Plugin "${pluginId}" declares no sandboxed server runtime`)
    }
    return { row, serverRuntime, packageDir }
  }

  private hydrateProjectedIds(pluginId: string, metadata: ResolvedPackageMetadata): ResolvedPackageMetadata {
    const components = pluginComponentService.listByPlugin(pluginId)
    const skillIdByComponentKey = new Map(
      components.filter((c) => c.kind === 'skill').map((c) => [c.componentKey, c.targetId])
    )
    const mcpIdByComponentKey = new Map(
      components.filter((c) => c.kind === 'mcp').map((c) => [c.componentKey, c.targetId])
    )
    const skillRows = agentGlobalSkillService.listBySourcePluginId(pluginId)
    const skillIdByFolderKey = new Map(skillRows.map((row) => [normalizeFolderKey(row.folderName), row.id]))
    const serverRows = mcpServerService.listBySourcePluginId(pluginId)
    const serverIdByRef = new Map(serverRows.filter((row) => row.reference).map((row) => [row.reference!, row.id]))

    return {
      ...metadata,
      skills: metadata.skills.map((skill) => {
        const folderKey = normalizeFolderKey(resolvePluginSkillFolderName(pluginId, skill.id))
        const installedSkillId = skillIdByComponentKey.get(skill.id) ?? skillIdByFolderKey.get(folderKey)
        return installedSkillId ? { ...skill, installedSkillId } : skill
      }),
      mcpServers: metadata.mcpServers.map((server) => {
        const installedServerId =
          mcpIdByComponentKey.get(server.key) ?? serverIdByRef.get(`plugin:${pluginId}:${server.key}`)
        return installedServerId ? { ...server, installedServerId } : server
      })
    }
  }

  private async parseInstalledPackage(
    pluginId: string,
    packageDir: string,
    dataDir: string,
    row?: Pick<PluginInstallationRow, 'installMode' | 'grantsJson'> | null
  ): Promise<ParsedPluginPackage> {
    const effectiveRow = row !== undefined ? row : pluginInstallationService.getById(pluginId)
    if (effectiveRow?.installMode === 'skills-only') {
      return parsePluginPackage(packageDir, {
        pluginDataDir: dataDir,
        fallbackName: pluginId,
        pluginIdOverride: pluginId,
        parseMode: 'skills-only'
      })
    }

    const projectedSkillComponents = pluginComponentService.listByPluginAndKind(pluginId, 'skill')
    const projectedSkillRows = agentGlobalSkillService.listBySourcePluginId(pluginId)
    const hasProjectedSkills = projectedSkillComponents.length > 0 || projectedSkillRows.length > 0
    // Legacy rows predating `install_mode` and `grants_json` must never silently activate a server runtime.
    const isLegacyPreServerRow =
      effectiveRow != null && effectiveRow.installMode == null && effectiveRow.grantsJson == null

    const projectedSkillKeys = new Set(projectedSkillComponents.map((component) => component.componentKey))

    try {
      const parsed = await parsePluginPackage(packageDir, {
        pluginDataDir: dataDir,
        fallbackName: pluginId,
        pluginIdOverride: pluginId
      })
      const parsedSkillIds = new Set(parsed.skills.map((skill) => skill.id))
      const parsedSkillFolderKeys = new Set(
        parsed.skills.map((skill) => normalizeFolderKey(resolvePluginSkillFolderName(pluginId, skill.id)))
      )
      const matchesProjectedSkills =
        !hasProjectedSkills ||
        (parsed.id === pluginId &&
          parsed.skills.length > 0 &&
          (projectedSkillKeys.size > 0
            ? [...projectedSkillKeys].every((skillId) => parsedSkillIds.has(skillId))
            : projectedSkillRows.every((skillRow) =>
                parsedSkillFolderKeys.has(normalizeFolderKey(skillRow.folderName))
              )))

      if (matchesProjectedSkills || effectiveRow?.installMode === 'auto') {
        if (isLegacyPreServerRow && parsed.serverRuntime) {
          const withoutServer = { ...parsed }
          delete (withoutServer as { serverRuntime?: unknown }).serverRuntime
          return withoutServer
        }
        return parsed
      }
    } catch (error) {
      if (!hasProjectedSkills || effectiveRow?.installMode === 'auto') {
        throw error
      }
    }

    return parsePluginPackage(packageDir, {
      pluginDataDir: dataDir,
      fallbackName: pluginId,
      pluginIdOverride: pluginId,
      parseMode: 'skills-only'
    })
  }

  private async resolveCatalogItem(row: PluginInstallationRow): Promise<PluginCatalogItem | null> {
    const liveSummary = application.get('PluginRegistryService').getPlugin(row.id)
    const cached = this.metadataCache.get(row.id)
    if (cached && cached.digest === row.digest) {
      return buildCatalogItem(row, this.hydrateProjectedIds(row.id, cached.metadata), liveSummary)
    }

    // Serialize cold disk reads per plugin so in-flight swaps/rollbacks cannot poison metadataCache.
    return this.getPluginLock(row.id).runExclusive(async () => {
      const current = pluginInstallationService.getById(row.id)
      if (!current) return null

      const currentLiveSummary = application.get('PluginRegistryService').getPlugin(current.id)
      const cachedAfterLock = this.metadataCache.get(current.id)
      if (cachedAfterLock && cachedAfterLock.digest === current.digest) {
        return buildCatalogItem(
          current,
          this.hydrateProjectedIds(current.id, cachedAfterLock.metadata),
          currentLiveSummary
        )
      }

      const packageDir = application.getPath('feature.plugins.packages', current.id)
      const dataDir = application.getPath('feature.plugins.data', current.id)
      try {
        const parsed = await this.parseInstalledPackage(current.id, packageDir, dataDir, current)
        const metadata = toCatalogMetadata(parsed)
        this.metadataCache.set(current.id, { digest: current.digest, metadata })
        return buildCatalogItem(current, this.hydrateProjectedIds(current.id, metadata), currentLiveSummary)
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
        const parsed = await this.parseInstalledPackage(row.id, packageDir, dataDir, row)
        this.metadataCache.set(row.id, { digest: row.digest, metadata: toCatalogMetadata(parsed) })
        if (!parsed.serverRuntime) continue
        const runtimeRev = await this.materializeRuntimeRevision(row.id, packageDir, row.digest)
        await this.syncInstalledServerRuntime(
          row.id,
          parsed.version || row.version || '0.0.0',
          runtimeRev.runtimeRoot,
          row.installState === 'installed-enabled',
          parsed.serverRuntime,
          row.grantsJson,
          { revisionId: runtimeRev.revisionId }
        )
        await this.pruneUnusedRuntimeRevisions(row.id).catch(() => {})
      } catch (error) {
        logger.warn('Failed to discover installed server plugin on startup', {
          pluginId: row.id,
          packageDir,
          error
        })
      }
    }
  }

  private getPluginRevisionsRoot(pluginId: string): string {
    return path.join(application.getPath('feature.plugins.packages'), '.revisions', pluginId)
  }

  private async resolveOrMaterializeRevision(
    pluginId: string,
    packageDir: string,
    digest: string
  ): Promise<{ readonly runtimeRoot: string; readonly revisionId?: string }> {
    const liveTarget = application.get('PluginRegistryService').getPluginTarget(pluginId)
    if (
      liveTarget &&
      liveTarget.mode !== 'in-process' &&
      liveTarget.pluginRoot &&
      (await this.pathExists(liveTarget.pluginRoot))
    ) {
      return { runtimeRoot: liveTarget.pluginRoot, revisionId: liveTarget.revisionId }
    }
    return this.materializeRuntimeRevision(pluginId, packageDir, digest)
  }

  private async materializeRuntimeRevision(
    pluginId: string,
    sourceDir: string,
    digest: string
  ): Promise<{ readonly runtimeRoot: string; readonly revisionId: string }> {
    const safePrefix = digest.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'rev'
    const revisionId = `${safePrefix}-${randomUUID().slice(0, 8)}`
    const revisionsRoot = this.getPluginRevisionsRoot(pluginId)
    await fs.promises.mkdir(revisionsRoot, { recursive: true })
    const runtimeRoot = path.join(revisionsRoot, revisionId)
    await copyDirectoryRecursive(sourceDir, runtimeRoot)
    return { runtimeRoot, revisionId }
  }

  private async pruneUnusedRuntimeRevisions(pluginId: string): Promise<void> {
    const revisionsRoot = this.getPluginRevisionsRoot(pluginId)
    let entries: string[]
    try {
      entries = await fs.promises.readdir(revisionsRoot)
    } catch {
      return
    }
    const referenced = new Set(
      [...application.get('PluginRegistryService').getReferencedPluginRoots(pluginId)].map((root) => path.resolve(root))
    )
    for (const entry of entries) {
      const candidate = path.resolve(revisionsRoot, entry)
      if (!referenced.has(candidate)) {
        await fs.promises.rm(candidate, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  private async syncInstalledServerRuntime(
    pluginId: string,
    version: string,
    packageDir: string,
    enabled: boolean,
    serverRuntime: ParsedPluginServerRuntime | undefined,
    storedGrantsJson: unknown,
    options?: {
      readonly revisionId?: string
      readonly revokeImmediate?: boolean
      readonly throwOnFailure?: boolean
      readonly isReplacement?: boolean
      readonly deferStagedCommit?: boolean
      readonly holdUpdatingOnFailure?: boolean
      readonly onCandidateGeneration?: (generation: number) => void
    }
  ): Promise<void> {
    const registry = application.get('PluginRegistryService')
    if (!serverRuntime) {
      if (registry.hasPlugin(pluginId) && !registry.isBuiltinPlugin(pluginId)) {
        await registry.unregisterPluginRuntime(pluginId)
      }
      return
    }

    const policy = buildSandboxedPolicy(pluginId, serverRuntime, storedGrantsJson)
    const mode = serverRuntime.isolation === 'dedicated' ? 'sandbox-dedicated' : 'sandbox-bucket-1'
    if (registry.hasPlugin(pluginId)) {
      await registry.updatePlugin(pluginId, {
        version,
        policy,
        allowDisabled: true,
        activateIfDormant: false,
        ...(options?.revokeImmediate ? { revokeImmediate: true } : {}),
        ...(options?.throwOnFailure ? { throwOnFailure: true } : {}),
        ...(options?.isReplacement !== undefined ? { isReplacement: options.isReplacement } : {}),
        ...(options?.deferStagedCommit !== undefined ? { deferStagedCommit: options.deferStagedCommit } : {}),
        ...(options?.holdUpdatingOnFailure !== undefined
          ? { holdUpdatingOnFailure: options.holdUpdatingOnFailure }
          : {}),
        ...(options?.onCandidateGeneration ? { onCandidateGeneration: options.onCandidateGeneration } : {}),
        target: {
          mode,
          pluginId,
          version,
          pluginRoot: packageDir,
          ...(options?.revisionId !== undefined ? { revisionId: options.revisionId } : {}),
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
      ...(options?.revisionId !== undefined ? { revisionId: options.revisionId } : {}),
      entryPath: serverRuntime.entryPath,
      policy
    })
  }

  private async assertCompatibleUpgradeIdentity(
    existingRow: PluginInstallationRow,
    incomingParsed: ParsedPluginPackage,
    incomingFetched: FetchedPluginSource
  ): Promise<void> {
    const existingPackageDir = application.getPath('feature.plugins.packages', existingRow.id)
    const existingDataDir = application.getPath('feature.plugins.data', existingRow.id)
    let existingParsed: ParsedPluginPackage
    try {
      existingParsed = await this.parseInstalledPackage(
        existingRow.id,
        existingPackageDir,
        existingDataDir,
        existingRow
      )
    } catch {
      throw new IpcError(
        IpcErrorCode.VALIDATION_FAILED,
        `Installed plugin "${existingRow.id}" cannot be verified on disk; uninstall it before installing a replacement`
      )
    }

    const existingFamily = getManifestFamily(existingParsed.manifestSource)
    const incomingFamily = getManifestFamily(incomingParsed.manifestSource)
    const mismatch = (): never => {
      throw new IpcError(
        IpcErrorCode.VALIDATION_FAILED,
        `Plugin ID "${incomingParsed.id}" is already installed by a different package; uninstall the existing plugin first`
      )
    }

    if (existingFamily !== incomingFamily || existingParsed.name !== incomingParsed.name) {
      mismatch()
    }

    const existingDev = normalizeIdentityText(existingParsed.display.developerName)
    const incomingDev = normalizeIdentityText(incomingParsed.display.developerName)
    const existingRepo = normalizeIdentityUrl(existingParsed.display.repository)
    const incomingRepo = normalizeIdentityUrl(incomingParsed.display.repository)
    const existingHomepage = normalizeIdentityUrl(existingParsed.display.homepage)
    const incomingHomepage = normalizeIdentityUrl(incomingParsed.display.homepage)

    if (incomingFamily === 'mcp-package') {
      if ((existingDev !== undefined || incomingDev !== undefined) && existingDev !== incomingDev) {
        mismatch()
      }
      if ((existingRepo !== undefined || incomingRepo !== undefined) && existingRepo !== incomingRepo) {
        mismatch()
      }
      if ((existingHomepage !== undefined || incomingHomepage !== undefined) && existingHomepage !== incomingHomepage) {
        mismatch()
      }
    } else {
      if (existingDev && incomingDev && existingDev !== incomingDev) {
        mismatch()
      }
      if (existingRepo && incomingRepo && existingRepo !== incomingRepo) {
        mismatch()
      }
      if (existingHomepage && incomingHomepage && existingHomepage !== incomingHomepage) {
        mismatch()
      }
    }

    if (
      existingRow.source === 'remote' &&
      incomingFetched.sourceKind === 'remote' &&
      existingRow.sourceUrl &&
      incomingFetched.sourceUrl &&
      extractRemoteRepoIdentity(existingRow.sourceUrl) !== extractRemoteRepoIdentity(incomingFetched.sourceUrl)
    ) {
      mismatch()
    }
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
