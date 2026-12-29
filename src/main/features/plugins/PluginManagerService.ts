import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { Mutex } from 'async-mutex'
import semver from 'semver'

import { application } from '@application'
import { PLUGIN_ID_PATTERN, type PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import type { ServerPluginModule } from '@cherrystudio/plugin-sdk/server'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { mcpServerService, type PluginMcpChanges } from '@data/services/McpServerService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { type InstalledPlugin, pluginInstallationService } from '@data/services/PluginInstallationService'
import { pluginService } from '@data/services/PluginService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { loggerService } from '@logger'
import { skillService, type PreparedPluginSkillsSync } from '@main/ai/skills/SkillService'
import { BaseService, DependsOn, Injectable, LifecycleState, Phase, ServicePhase } from '@main/core/lifecycle'
import {
  codeMatePlugin,
  builtinAgentPlugins,
  initializeBuiltinPlugins,
  restoreBuiltinPlugin,
  builtinPreference,
  isBuiltinEnabled
} from '@main/services/plugins/builtinAgentPlugins'
import { getBuiltinComponentAccess, patchBuiltinComponentAccess } from '@main/services/plugins/builtinPluginAccess'
import { builtinPluginState } from '@main/services/plugins/builtinPluginState'
import { getBuiltinServerPlugins, parseServerPluginManifest } from '@main/services/plugins/registerBuiltinPlugins'
import { copyDirectoryRecursive } from '@main/utils/fileOperations'
import { normalizeFolderKey, resolvePluginSkillFolderName } from '@main/utils/skillNaming'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'
import type { ComponentChange, McpComponentAccess } from '@shared/data/types/mcpServer'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import { pluginErrorCodes } from '@shared/ipc/errors/plugin'
import { skillErrorCodes } from '@shared/ipc/errors/skill'
import type { PluginCatalogItem, PluginInstallPreview, PluginInstallSourceRequest } from '@shared/ipc/schemas/plugin'
import type { WindowId } from '@shared/ipc/types'
import type {
  SkillImportSystemOptions,
  SkillInstallFromDirectoryOptions,
  SkillInstallFromZipOptions,
  RepositorySkillRegistry,
  SkillInstallOptions,
  SkillRemoteUpdateCheck
} from '@shared/types/skill'
import type { MarketplaceInstallResult, MarketplaceSkillDetail } from '@shared/types/skillMarketplace'

import {
  computeDirectoryDigest,
  inspectPackageDigest,
  isPathWithinAnyRoot,
  type PackageDigest
} from './package/containment'
import type { Release } from './package/official/contracts'
import { readOfficialDisplay, readPayload, writePayload } from './package/official/installed'
import {
  OfficialActivation,
  type PrepareOfficialPlugin,
  readPending,
  writePending
} from './package/official/OfficialActivation'
import type { DownloadOptions, OfficialPluginClient, VerifiedPackage } from './package/official/OfficialPluginClient'
import { createOfficialClient, prepareOfficialServer } from './package/official/runtime'
import { type ParsedPluginPackage, parsePluginPackage } from './package/parser'
import {
  decodeUnreservedPercentEscapes,
  type FetchedPluginSource,
  fetchPluginArchiveBuffer,
  fetchPluginSource
} from './package/sourceFetcher'
import { applyPluginMcpProjectionTx } from './projection/mcpProjector'
import { type PluginSkillProjectionOverride, preparePluginSkillsProjection } from './projection/skillProjector'
import { createMarketplacePreview, getMarketplaceSkill } from './skills/cherrySkillMarketplace'
import {
  applyLegacySkillRemoteUpdate,
  checkLegacySkillRemoteUpdate,
  importSystemSkill,
  installMarketplaceSkill,
  installFetchedSkill,
  installRemoteSkill,
  installSkillFromDirectory,
  installSkillFromZip,
  installSubscriptionSkill
} from './skills/PluginSkillDistribution'
import { SkillRepositoryCheckout } from './skills/SkillRepositoryCheckout'

const logger = loggerService.withContext('PluginManagerService')

const PREVIEW_TTL_MS = 15 * 60 * 1000
const PREVIEW_SWEEP_INTERVAL_MS = 60 * 1000

interface ResolvedPackageMetadata {
  readonly artwork?: Readonly<Record<string, string>>
  readonly manifestSource: string
  readonly display: PluginCatalogItem['display']
  readonly skills: PluginCatalogItem['skills']
  readonly mcpServers: PluginInstallPreview['mcpServers']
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

interface PostSwapTreeFile {
  readonly relPath: string
  readonly fullPath: string
  readonly mode: number
  readonly size: number
}

function canonicalPostSwapTreeKey(relPath: string): string {
  // Only the root descriptor is renamed `skill.md` -> `SKILL.md` during reconcile,
  // so only the root name may be canonicalized. Nested `SKILL.md`/`skill.md` files
  // are distinct files on case-sensitive filesystems (the installer keys them by
  // their exact nested paths); canonicalizing those would conflate two different
  // helpers and make an edit to one invisible to rollback preservation.
  if (!relPath.includes('/') && relPath.toLowerCase() === 'skill.md') {
    return 'SKILL.md'
  }
  return relPath
}

async function collectPostSwapTreeFiles(rootDir: string): Promise<Map<string, PostSwapTreeFile>> {
  const files = new Map<string, PostSwapTreeFile>()
  const walk = async (dir: string, relDir: string): Promise<void> => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name
      const fullPath = path.join(dir, entry.name)
      const stats = await fs.promises.lstat(fullPath)
      if (stats.isSymbolicLink()) continue
      if (stats.isDirectory()) {
        await walk(fullPath, relPath)
      } else if (stats.isFile()) {
        files.set(canonicalPostSwapTreeKey(relPath), { relPath, fullPath, mode: stats.mode, size: stats.size })
      }
    }
  }
  await walk(rootDir, '')
  return files
}

async function postSwapFilesMatch(a: PostSwapTreeFile, b: PostSwapTreeFile): Promise<boolean> {
  if (a.size !== b.size || (a.mode & 0o111) !== (b.mode & 0o111)) return false
  const [aContent, bContent] = await Promise.all([fs.promises.readFile(a.fullPath), fs.promises.readFile(b.fullPath)])
  return aContent.equals(bContent)
}

/**
 * Preserve external edits saved into a just-published package tree when the commit is
 * rolled back. Files in the swapped tree that differ from the staged package (or that
 * the staged package lacks) are post-swap edits: merging them into the quarantined
 * backup restores them at the installed path instead of deleting them with the
 * rejected replacement. Identical files — the unpublished-version bytes themselves —
 * are never merged.
 *
 * A post-swap edit is merged only when doing so cannot destroy a distinct incumbent
 * version: the backup has no file at that path, or the backup file is byte-identical
 * to the staged file (so overwriting it loses nothing that the staged package does
 * not already carry). When the backup holds a different version — e.g. a first editor
 * saved into the incumbent tree before the swap and a second editor saved a different
 * version into the published replacement — the backup is left untouched and the
 * swapped file is reported as unpreserved instead of being copied over the only copy
 * of the first edit. Likewise, a merge that fails (e.g. the backup holds a regular
 * file `helpers` where the replacement has a directory `helpers/`, so the destination
 * directory cannot be created) marks that file unpreserved rather than aborting the
 * remaining files. The caller retains the rejected swapped tree whenever this returns
 * true, so unpreserved edits survive on disk instead of being deleted with it.
 */
async function preservePostSwapEdits(swappedDir: string, stagedDir: string, backupDir: string): Promise<boolean> {
  const [swappedFiles, stagedFiles, backupFiles] = await Promise.all([
    collectPostSwapTreeFiles(swappedDir),
    collectPostSwapTreeFiles(stagedDir),
    collectPostSwapTreeFiles(backupDir)
  ])
  let unpreserved = false
  for (const [key, entry] of swappedFiles) {
    try {
      const stagedEntry = stagedFiles.get(key)
      if (stagedEntry && (await postSwapFilesMatch(entry, stagedEntry))) continue
      const backupEntry = backupFiles.get(key)
      if (backupEntry && (await postSwapFilesMatch(entry, backupEntry))) continue
      const canMergeIntoBackup =
        !backupEntry || (stagedEntry !== undefined && (await postSwapFilesMatch(backupEntry, stagedEntry)))
      if (!canMergeIntoBackup) {
        // Both trees carry a distinct version of this path; overwriting the backup
        // would destroy the incumbent edit. Leave the backup untouched and let the
        // caller retain the swapped tree.
        unpreserved = true
        continue
      }
      const destRelPath = backupEntry ? backupEntry.relPath : entry.relPath
      const destPath = path.join(backupDir, ...destRelPath.split('/'))
      await fs.promises.mkdir(path.dirname(destPath), { recursive: true })
      await fs.promises.copyFile(entry.fullPath, destPath)
      await fs.promises.chmod(destPath, entry.mode).catch(() => undefined)
    } catch {
      // A single file that cannot be merged (path-type conflict, vanishing entry,
      // ...) must not abort preservation of the remaining files; retain the tree.
      unpreserved = true
    }
  }
  for (const [key, stagedEntry] of stagedFiles) {
    if (swappedFiles.has(key)) continue
    // The staged file was deleted from the published replacement after the swap.
    // Propagate that deletion to the backup only when the backup copy is identical
    // to the staged file; a distinct incumbent version is retained instead of being
    // deleted by a deletion it never saw.
    const backupEntry = backupFiles.get(key)
    if (!backupEntry) continue
    try {
      if (await postSwapFilesMatch(backupEntry, stagedEntry)) {
        await fs.promises.rm(path.join(backupDir, ...backupEntry.relPath.split('/')), { force: true })
      }
    } catch {
      // Retaining the backup file is the data-preserving outcome; nothing to record.
    }
  }
  return unpreserved
}

function extractRemoteRepoIdentity(sourceUrl?: string | null): string | undefined {
  const trimmed = sourceUrl?.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.hostname.toLowerCase() === 'github.com') {
      const segments = parsed.pathname.split('/').filter(Boolean).map(decodeUnreservedPercentEscapes)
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

function extractCatalogMcpEnv(
  env: Record<string, string> | undefined,
  injectedRoots?: { pluginRoot: string; pluginData?: string }
): Record<string, string> | undefined {
  if (!env) return undefined
  const filtered: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (key === 'PLUGIN_ROOT' && value === injectedRoots?.pluginRoot) continue
    if (key === 'PLUGIN_DATA' && injectedRoots?.pluginData && value === injectedRoots.pluginData) continue
    filtered[key] = value
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined
}

function toCatalogMetadata(
  parsed: ParsedPluginPackage,
  injectedRoots?: { pluginRoot: string; pluginData?: string }
): ResolvedPackageMetadata {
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
    mcpServers: parsed.mcpServers.map((server) => {
      const env = extractCatalogMcpEnv(server.env, injectedRoots)
      const headers = server.headers && Object.keys(server.headers).length > 0 ? { ...server.headers } : undefined
      return {
        key: server.key,
        name: server.name,
        type: server.type,
        ...(server.command ? { command: server.command } : {}),
        ...(server.args ? { args: [...server.args] } : {}),
        ...(server.baseUrl ? { baseUrl: server.baseUrl } : {}),
        ...(env ? { env } : {}),
        ...(headers ? { headers } : {}),
        sourceFile: server.sourceFile
      }
    }),
    diagnostics: parsed.diagnostics.map((d) => ({
      level: d.level,
      code: d.code,
      message: d.message,
      ...(d.path ? { path: d.path } : {})
    }))
  }
}

function rowToDescriptorSummary(row: InstalledPlugin): PluginDescriptorSummary {
  const enabled = row.installState === 'installed-enabled'
  return {
    id: row.id,
    version: row.version ?? '0.0.0',
    builtin: false,
    installState: enabled ? 'installed-enabled' : 'installed-disabled',
    runtimeState: 'dormant',
    generation: 0
  }
}

function isReservedPluginId(pluginId: string): boolean {
  return /^(builtin|cherry)\./i.test(pluginId) || getBuiltinServerPlugins().some((mod) => mod.id === pluginId)
}

function availableBuiltins() {
  return getBuiltinServerPlugins().filter((mod) => !builtinPluginState.isShadowed(mod.id))
}

function findBuiltin(pluginId: string) {
  return availableBuiltins().find((mod) => mod.id === pluginId)
}

function builtinSummary(mod: ServerPluginModule): PluginDescriptorSummary {
  return {
    id: mod.id,
    version: mod.version ?? '0.0.1',
    builtin: true,
    installState: isBuiltinEnabled(mod.id) ? 'installed-enabled' : 'installed-disabled',
    ...application.get('PluginRegistryService').getRuntime(mod.id)
  }
}

function builtinCatalogItem(mod: ServerPluginModule): PluginCatalogItem {
  const plugin = builtinAgentPlugins.find((entry) => entry.id === mod.id)
  const installed = plugin ? agentGlobalSkillService.listBySourcePluginId(mod.id) : []
  const skills =
    plugin?.skills
      .filter(
        (folder) => plugin !== codeMatePlugin || installed.some((skill) => skill.folderName.toLowerCase() === folder)
      )
      .map((folder) => {
        const owned = installed.find((skill) => skill.folderName.toLowerCase() === folder)
        return {
          id: folder,
          name: owned?.name ?? folder,
          relativeDir: folder,
          installedSkillId: owned?.id,
          description: owned?.description ?? undefined
        }
      }) ?? []
  return {
    ...builtinSummary(mod),
    source: 'builtin',
    sourceUrl: null,
    display: {
      displayName: plugin?.displayName ?? titleCaseId(mod.id)
    },
    skills:
      plugin && 'roleSkills' in plugin
        ? [...skills, ...plugin.roleSkills.map((name) => ({ id: name, name, relativeDir: name }))]
        : skills,
    mcpServers:
      plugin?.mcpServers.map((mcp) => ({
        key: mcp.key,
        tools: [...mcp.tools],
        name: mcp.name,
        type: 'inMemory' as const,
        sourceFile: mod.id
      })) ?? [],
    diagnostics: []
  }
}

interface ProjectedPluginIdsEntry {
  readonly skillIdByComponentKey: Map<string, string>
  readonly mcpIdByComponentKey: Map<string, string>
  readonly skillIdByFolderKey: Map<string, string>
  readonly serverIdByRef: Map<string, string>
  hasProjectedSkills: boolean
}

const CATALOG_PARSE_CONCURRENCY = 6

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(limit, items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex++
        results[currentIndex] = await fn(items[currentIndex], currentIndex)
      }
    })
  )
  return results
}

function buildCatalogItem(row: InstalledPlugin, metadata: ResolvedPackageMetadata): PluginCatalogItem {
  const summary = rowToDescriptorSummary(row)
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
  private activation?: OfficialActivation
  private official?: OfficialPluginClient
  private readonly officialPreviews = new Map<
    string,
    {
      sender: WindowId
      expires: number
      pkg: Pick<VerifiedPackage, 'release' | 'bytes'>
      digest: string
      base?: string
    }
  >()
  private catalogRevision = 0
  private readonly pluginLocks = new Map<string, Mutex>()
  private readonly skillRepositoryCheckout = new SkillRepositoryCheckout()
  private readonly pendingPreviews = new Map<string, PendingPreview>()
  private readonly verifiedUiPackages = new Map<string, PackageDigest & { raw: string }>()
  private readonly metadataCache = new Map<string, CachedPackageMetadata>()
  private readonly marketplacePreview = createMarketplacePreview()
  private readonly marketplaceInstalls = new Map<
    string,
    { selection: string; task: Promise<MarketplaceInstallResult> }
  >()

  private pruneTask?: Promise<void>
  private startupPrunes: Set<string> | undefined = new Set()

  private async mountBuiltin(mod: ServerPluginModule): Promise<void> {
    const registry = application.get('PluginRegistryService')
    await registry.registerPlugin(mod, { activate: isBuiltinEnabled(mod.id) })
    const key = builtinPreference(mod.id)
    if (key) {
      this.registerDisposable(
        application.get('PreferenceService').subscribeChange(key, () => {
          if (this.state === LifecycleState.Stopping || this.isStopped || this.isDestroyed) return
          // A plugin-page write also triggers this callback. Check the live state after that write releases its lock.
          void this.getPluginLock(mod.id)
            .runExclusive(async () => {
              if ((registry.getRuntime(mod.id).runtimeState === 'active') !== isBuiltinEnabled(mod.id)) {
                await this.syncBuiltin(mod)
              }
            })
            .catch((error) => logger.error('Failed to synchronize built-in plugin', { pluginId: mod.id, error }))
        })
      )
    }
  }

  protected async onReady(): Promise<void> {
    if (!this.official) {
      const client = createOfficialClient()
      if (client) this.configureOfficialPlugins(client, prepareOfficialServer)
    }
    this.official?.reopen()
    await this.recoverPendingUninstalls()
    initializeBuiltinPlugins(getBuiltinServerPlugins().map((mod) => mod.id))
    this.registerDisposable(
      agentGlobalSkillService.onGlobalEnabledChanged(({ pluginId }) => {
        if (this.state === LifecycleState.Stopping || this.isStopped || this.isDestroyed) return
        if (pluginId && findBuiltin(pluginId)) {
          application.get('IpcApiService').broadcast('plugin.access_changed', { pluginId })
        }
      })
    )
    const builtins = availableBuiltins()
    for (const mod of builtins) {
      await this.mountBuiltin(mod)
    }
    const installed = pluginInstallationService.listAll()
    if (installed.some((row) => row.source === 'official' && row.installState === 'installed-enabled'))
      await this.official?.refresh().catch(() => logger.warn('Official catalog refresh unavailable'))
    for (const row of installed) {
      if (row.source === 'official' && this.activation) {
        await this.getPluginLock(row.id).runExclusive(async () => {
          const current = pluginInstallationService.getById(row.id)
          if (current?.source !== 'official') return
          try {
            await this.activation?.recover(current)
          } catch {
            logger.warn('Official plugin recovery failed', { pluginId: row.id })
          }
          this.broadcastOfficial(row.id)
        })
      }
      if (row.installState === 'installed-enabled') continue
      await application.get('McpRuntimeService').reconcilePluginServers(row.id)
    }
    // A window may have requested its initial list before the providers finished activating.
    for (const mod of builtins) this.broadcastStateChanged(builtinSummary(mod))
    this.registerInterval(() => {
      this.skillRepositoryCheckout.expire()
      this.marketplacePreview.expire()
      void this.expirePendingPreviews()
    }, PREVIEW_SWEEP_INTERVAL_MS)
  }

  protected override onAllReady(): void {
    const pending = this.startupPrunes
    this.startupPrunes = undefined
    if (!pending?.size) return
    const timer = setTimeout(() => {
      if (this.isReady) this.pruneTask = this.resumePrunes(pending)
    }, 1000)
    this.registerDisposable(() => clearTimeout(timer))
  }

  private async resumePrunes(pending: Set<string>): Promise<void> {
    for (const pluginId of pending) {
      if (!this.isReady) return
      try {
        await this.uninstall(pluginId, { cleanupOnly: true })
      } catch (error) {
        logger.warn('Plugin uninstall recovery pending', { pluginId, error })
      }
    }
  }

  protected async onStop(): Promise<void> {
    this.official?.close()
    this.officialPreviews.clear()
    await this.pruneTask
    await Promise.all([...this.pluginLocks.values()].map((lock) => lock.waitForUnlock()))
    await this.activation?.stop()
  }

  protected async onDestroy(): Promise<void> {
    await this.skillRepositoryCheckout.clear()
    await this.marketplacePreview.clear()
    this.verifiedUiPackages.clear()
    this.metadataCache.clear()
    const entries = [...this.pendingPreviews.values()]
    this.pendingPreviews.clear()
    await Promise.allSettled(entries.map((entry) => fs.promises.rm(entry.stagingDir, { recursive: true, force: true })))
  }

  listPlugins(): PluginDescriptorSummary[] {
    const builtins = availableBuiltins().map(builtinSummary)
    const installed = pluginInstallationService.listAll().map((row) => this.installedSummary(row))
    const registry = application.get('PluginRegistryService')
    return [...builtins, ...installed].map((summary) => ({
      ...summary,
      cacheEpoch: summary.cacheEpoch ?? registry.getPluginCacheEpoch(summary.id),
      revision: this.catalogRevision
    }))
  }

  /** Official contributions come from the active, verified server. Local manifests remain data-only. */
  async readUiManifest(pluginId: string) {
    if (!PLUGIN_ID_PATTERN.test(pluginId) || pluginId.includes('..') || findBuiltin(pluginId)) return null
    const row = pluginInstallationService.getById(pluginId)
    if (!row || row.id !== pluginId) return null
    if (row.source === 'official') {
      const state = this.activation?.state(pluginId)
      if (row.installState !== 'installed-enabled' || state?.runtimeState !== 'active') return null
      const { artwork } = await this.officialMetadata(row)
      const publication = application.get('PluginRegistryService').getSurfaces(pluginId, state.generation)
      return publication
        ? {
            kind: 'surfaces',
            pluginId,
            generation: state.generation,
            declaration: publication.declaration,
            artwork,
            workers: publication.workers
          }
        : null
    }
    return this.getPluginLock(pluginId).runExclusive(async () => {
      const current = pluginInstallationService.getById(pluginId)
      if (current?.source === 'official' || current?.installState !== 'installed-enabled') return null
      const dir = application.getPath('feature.plugins.packages', pluginId)
      const file = path.join(dir, 'plugin.json')
      try {
        if (!(await fs.promises.lstat(dir)).isDirectory()) return null
        const stat = await fs.promises.lstat(file)
        if (!stat.isFile() || stat.size > 256 * 1024) return null
        const raw = await fs.promises.readFile(file, 'utf8')
        const ui = JSON.parse(raw)?.extensions?.['com.cherryai.studio']?.ui
        if (!ui || ui.id !== pluginId || ui.execution === 'trusted-worker') return null
        const manifest = parseServerPluginManifest(ui)
        const cached = this.verifiedUiPackages.get(pluginId)
        const previous = cached?.digest === current.digest && cached.raw === raw ? cached : undefined
        const verified = await inspectPackageDigest(dir, previous)
        if (verified.digest !== current.digest || (await fs.promises.readFile(file, 'utf8')) !== raw) return null
        this.verifiedUiPackages.set(pluginId, { ...verified, raw })
        return manifest
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          logger.warn('Ignoring invalid plugin UI manifest', { pluginId })
        return null
      }
    })
  }

  async listCatalog(): Promise<PluginCatalogItem[]> {
    const builtins = availableBuiltins().map(builtinCatalogItem)
    const rows = pluginInstallationService.listAll()
    if (rows.length === 0) return builtins
    const projectedIndex = this.buildProjectedIdsIndex()
    const installed = (
      await mapWithConcurrency(rows, CATALOG_PARSE_CONCURRENCY, (row) => this.resolveCatalogItem(row, projectedIndex))
    ).filter((item): item is PluginCatalogItem => item !== null)
    return [...builtins, ...installed]
  }

  async getCatalogItem(pluginId: string): Promise<PluginCatalogItem | null> {
    const builtin = findBuiltin(pluginId)
    if (builtin) return builtinCatalogItem(builtin)
    const row = pluginInstallationService.getById(pluginId)
    if (!row) return null
    return this.resolveCatalogItem(row)
  }

  /** Main bootstrap supplies the host policy once. Renderer requests cannot choose pins or a transport. */
  configureOfficialPlugins(client: OfficialPluginClient, prepare: PrepareOfficialPlugin) {
    this.assertAcceptingChanges()
    if (this.official) throw new Error('Official client already configured')
    this.official = client
    this.activation = new OfficialActivation(client, prepare)
  }

  private officialClient() {
    this.assertAcceptingChanges()
    if (!this.official) throw new Error('Official plugin trust is unavailable')
    return this.official
  }

  private installedSummary(row: InstalledPlugin): PluginDescriptorSummary {
    const summary = rowToDescriptorSummary(row)
    return row.source === 'official' ? { ...summary, ...this.activation?.state(row.id) } : summary
  }

  private broadcastOfficial(id: string) {
    const row = pluginInstallationService.getById(id)
    if (row) this.broadcastStateChanged(this.installedSummary(row))
  }

  async refreshOfficialCatalog() {
    try {
      return await this.officialClient().refresh()
    } finally {
      await this.revalidateOfficialPlugins()
    }
  }

  private async revalidateOfficialPlugins() {
    // A failed drain must not prevent the remaining revoked plugins from losing access.
    const installed = pluginInstallationService.listAll().filter((row) => row.source === 'official')
    await Promise.all(
      installed.map((row) =>
        this.getPluginLock(row.id).runExclusive(async () => {
          const current = pluginInstallationService.getById(row.id)
          if (current?.source !== 'official' || this.activation?.state(row.id).runtimeState !== 'active') return
          try {
            await this.activation.revalidate(current)
          } finally {
            if (this.activation.state(row.id).runtimeState !== 'active') this.broadcastOfficial(row.id)
          }
        })
      )
    )
  }

  async listOfficialPlugins() {
    const releases = await this.refreshOfficialCatalog()
    const installed = new Set(this.listPlugins().map(({ id }) => id))
    const latest = new Map<string, Release>()
    for (const release of releases) {
      if (installed.has(release.pluginId)) continue
      const previous = latest.get(release.pluginId)
      if (!previous || semver.gt(release.version, previous.version)) latest.set(release.pluginId, release)
    }
    return [...latest.values()].map(({ pluginId, version, tarballLength }) => ({ pluginId, version, tarballLength }))
  }

  async pendingOfficialVersion(id: string) {
    return this.getPluginLock(id).runExclusive(async () => {
      const row = pluginInstallationService.getById(id)
      if (row?.source !== 'official') return null
      const change = await readPending(row)
      return change?.base === row.digest && change.phase === 'approved' ? change.version : null
    })
  }

  async previewOfficialInstall(
    pluginId: string,
    version: string,
    sender: WindowId,
    options?: DownloadOptions & { installOnly?: boolean }
  ) {
    if (!sender) throw new Error('Missing preview sender')
    if (options?.installOnly && pluginInstallationService.getById(pluginId)) throw new Error('Plugin already installed')
    const pkg = await this.officialClient().download(pluginId, version, options)
    options?.signal?.throwIfAborted()
    this.assertAcceptingChanges()
    const previous = pluginInstallationService.getById(pluginId)
    if (options?.installOnly && previous) throw new Error('Plugin already installed')
    if (findBuiltin(pluginId) || (previous && previous.source !== 'official'))
      throw new Error('Plugin identity already occupied')
    if (previous && (!previous.version || !semver.gt(version, previous.version)))
      throw new Error('Expected a newer official release')
    if (this.officialPreviews.size >= 4) throw new Error('Too many outstanding official previews')
    const previewId = randomUUID()
    this.officialPreviews.set(previewId, {
      pkg: { release: pkg.release, bytes: pkg.bytes },
      digest: pkg.archive.digest,
      sender,
      base: previous?.digest,
      expires: Date.now() + PREVIEW_TTL_MS
    })
    return {
      previewId,
      pluginId,
      version,
      existingVersion: previous?.version ?? null,
      digest: pkg.archive.digest,
      capabilityDigest: pkg.release.capabilityDigest,
      hostAccess: [...pkg.archive.manifest.extension.hostAccess]
    }
  }

  cancelOfficialInstall(previewId: string, sender: WindowId) {
    const preview = this.officialPreviews.get(previewId)
    if (!preview) return
    if (preview.sender !== sender) throw new Error('Invalid preview sender')
    this.officialPreviews.delete(previewId)
  }

  async confirmOfficialInstall(previewId: string, sender: WindowId, capabilityDigest: string) {
    const preview = this.officialPreviews.get(previewId)
    if (!preview || preview.sender !== sender || preview.pkg.release.capabilityDigest !== capabilityDigest)
      throw new Error('Invalid official consent')
    const { pkg } = preview
    const { pluginId, version, sourceSha, assetUrl } = pkg.release
    return this.getPluginLock(pluginId).runExclusive(async () => {
      if (!this.officialPreviews.delete(previewId) || preview.expires <= Date.now())
        throw new Error('Expired official preview')
      await this.recoverUninstall(pluginId)
      const existing = pluginInstallationService.getById(pluginId)
      if (existing?.digest !== preview.base || findBuiltin(pluginId) || (existing && existing.source !== 'official'))
        throw new Error('Official preview base changed')
      if (existing) {
        if (await readPending(existing)) throw new Error('An official update is already pending')
      } else if (
        (await this.pathExists(application.getPath('feature.plugins.data', pluginId))) &&
        !(await application.get('PluginRegistryService').hasOnlyProtectedData(pluginId))
      ) {
        throw new Error('Plugin identity already occupied')
      }
      const { digest } = preview
      const createdFile = await writePayload(pluginId, digest, pkg.bytes, existing ? 'update' : 'install')
      let saved: InstalledPlugin
      try {
        const payload = await readPayload(pluginId, digest)
        saved = await this.officialClient().withVerified(pluginId, version, payload, async (verified) => {
          this.assertAcceptingChanges()
          if (verified.archive.digest !== digest || preview.expires <= Date.now())
            throw new Error('Stale official preview')
          if (existing) {
            await writePending(pluginId, {
              base: existing.digest,
              candidate: digest,
              version,
              grant: capabilityDigest,
              phase: 'approved'
            })
            return existing
          }
          return application.get('DbService').withWriteTx((tx) => {
            if (pluginService.existsTx(tx, pluginId)) throw new Error('Plugin identity already occupied')
            return pluginInstallationService.upsertTx(tx, {
              id: pluginId,
              version,
              source: 'official',
              sourceUrl: assetUrl,
              commitSha: sourceSha,
              digest,
              installState: 'installed-disabled'
            })
          })
        })
      } catch (error) {
        if (createdFile) await fs.promises.rm(createdFile, { force: true })
        throw error
      }
      return this.broadcastStateChanged(this.installedSummary(saved))
    })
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

    if (isReservedPluginId(parsed.id)) {
      throw new IpcError(
        IpcErrorCode.VALIDATION_FAILED,
        `Plugin "${parsed.id}" conflicts with a built-in or reserved plugin ID`
      )
    }

    this.assertUniqueProjectedSkillFolders(parsed.id, parsed.skills)

    const digest = await computeDirectoryDigest(fetched.packageRoot)
    const existing = pluginInstallationService.getById(parsed.id)
    if (existing) {
      await this.assertCompatibleUpgradeIdentity(existing, parsed, fetched)
    }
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
    this.assertAcceptingChanges()
    this.pendingPreviews.set(previewId, pending)

    const realPackageRoot = await fs.promises.realpath(fetched.packageRoot).catch(() => fetched.packageRoot)
    const meta = toCatalogMetadata(parsed, { pluginRoot: realPackageRoot })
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
    options?: { readonly minProjectedSkills?: number }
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
      const minProjectedSkills = options?.minProjectedSkills
      if (minProjectedSkills !== undefined && entry.parsed.skills.length < minProjectedSkills) {
        throw new IpcError(
          IpcErrorCode.VALIDATION_FAILED,
          `Plugin "${entry.parsed.id}" expected at least ${minProjectedSkills} skill(s), but parsed ${entry.parsed.skills.length}`
        )
      }
      const { catalogItem } = await this.commitStagedPackage({
        parsed: entry.parsed,
        minProjectedSkills,
        fetched: entry.fetched,
        digest: entry.digest,
        verifyStagedDigest: true,
        isUpgrade: entry.isUpgrade,
        allowUpgrade: entry.isUpgrade,
        senderId
      })
      return catalogItem
    } finally {
      await fs.promises.rm(entry.stagingDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  scanSkillRepository(repository: string, registry: RepositorySkillRegistry) {
    return this.skillRepositoryCheckout.scan(repository, registry)
  }

  installRepositorySkills(installSources: string[]) {
    return this.skillRepositoryCheckout.install(installSources, async (skill) => {
      await installFetchedSkill(this, skill)
    })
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

  getMarketplaceSkillDetail(id: string) {
    return getMarketplaceSkill(id, this.marketplacePreview)
  }

  installMarketplaceSkill(id: string, memberPaths?: string[]): Promise<MarketplaceInstallResult> {
    const selection = JSON.stringify(memberPaths?.toSorted() ?? null)
    const pending = this.marketplaceInstalls.get(id)
    if (pending)
      return pending.selection === selection
        ? pending.task
        : Promise.reject(new Error('Another selection is being installed'))
    const task = installMarketplaceSkill(this, id, memberPaths, this.marketplacePreview).finally(() => {
      this.marketplaceInstalls.delete(id)
    })
    this.marketplaceInstalls.set(id, { selection, task })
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
      readonly allowUpgrade?: boolean
      readonly initialEnabled?: boolean
      readonly initialMcpEnabled?: boolean
    }
  ): Promise<PluginCatalogItem> {
    const stagingDir = path.join(application.getPath('feature.plugins.staging'), `direct-${randomUUID()}`)
    try {
      const fetched = await fetchPluginSource(input, stagingDir)
      const { catalogItem } = await this.installStagedDirectoryDirect({
        fetched,
        pluginIdOverride: options?.pluginIdOverride,
        displayNameOverride: options?.displayNameOverride,
        skillOverrides: options?.skillOverrides,
        allowUpgrade: options?.allowUpgrade,
        initialEnabled: options?.initialEnabled,
        initialMcpEnabled: options?.initialMcpEnabled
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
    readonly allowUpgrade?: boolean
    readonly initialEnabled?: boolean
    readonly initialMcpEnabled?: boolean
    readonly expectExistingInstallation?: boolean
    readonly expectedSkillIds?: readonly string[]
    readonly expectedSkillContentHashes?: ReadonlyMap<string, string>
    /**
     * Re-validate caller-owned state (e.g. the installed skill tree on disk) inside the
     * plugin commit lock, immediately before the package swap. Throwing aborts the commit
     * with the installed package untouched.
     */
    readonly beforeSwapGuard?: () => Promise<void>
    /**
     * Re-validate the previous package tree after it has been renamed aside (but before
     * any DB commit) inside the plugin commit lock. Throwing aborts the commit and
     * restores the previous package, so an external edit that landed after
     * `beforeSwapGuard` read that tree (but before the rename) is preserved instead of
     * being deleted with the backup. Edits saved into the published replacement while
     * this guard runs are likewise preserved on rollback: files that diverge from the
     * staged package are merged into the backup before restoring it, unless the backup
     * holds a distinct version of the same path or the merge cannot be represented
     * there, in which case the backup is restored untouched and the rejected tree is
     * retained as a `.preserved-` sibling rather than deleted. This covers writes the
     * guards can observe through the installed/backup paths; a write through a file
     * descriptor held open across the rename, landing after the final inspection,
     * cannot be detected by path-based hashing.
     */
    readonly afterSwapGuard?: (previousPackageDir: string) => Promise<void>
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
      minProjectedSkills: options.minProjectedSkills,
      allowUpgrade: options.allowUpgrade,
      initialEnabled: options.initialEnabled,
      initialMcpEnabled: options.initialMcpEnabled,
      expectExistingInstallation: options.expectExistingInstallation,
      expectedSkillIds: options.expectedSkillIds,
      expectedSkillContentHashes: options.expectedSkillContentHashes,
      beforeSwapGuard: options.beforeSwapGuard,
      afterSwapGuard: options.afterSwapGuard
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
    readonly allowUpgrade?: boolean
    readonly initialEnabled?: boolean
    readonly initialMcpEnabled?: boolean
    readonly senderId?: WindowId | null
    readonly expectExistingInstallation?: boolean
    readonly expectedSkillIds?: readonly string[]
    readonly expectedSkillContentHashes?: ReadonlyMap<string, string>
    /**
     * Re-validate caller-owned state (e.g. the installed skill tree on disk) inside the
     * plugin commit lock, immediately before the package swap. Throwing aborts the commit
     * with the installed package untouched.
     */
    readonly beforeSwapGuard?: () => Promise<void>
    /**
     * Re-validate the previous package tree after it has been renamed aside (but before
     * any DB commit) inside the plugin commit lock. Throwing aborts the commit and
     * restores the previous package, so an external edit that landed after
     * `beforeSwapGuard` read that tree (but before the rename) is preserved instead of
     * being deleted with the backup. Edits saved into the published replacement while
     * this guard runs are likewise preserved on rollback: files that diverge from the
     * staged package are merged into the backup before restoring it, unless the backup
     * holds a distinct version of the same path or the merge cannot be represented
     * there, in which case the backup is restored untouched and the rejected tree is
     * retained as a `.preserved-` sibling rather than deleted. This covers writes the
     * guards can observe through the installed/backup paths; a write through a file
     * descriptor held open across the rename, landing after the final inspection,
     * cannot be detected by path-based hashing.
     */
    readonly afterSwapGuard?: (previousPackageDir: string) => Promise<void>
  }): Promise<{ catalogItem: PluginCatalogItem; projectedSkills: readonly InstalledSkill[] }> {
    const pluginId = params.parsed.id
    return this.getPluginLock(pluginId).runExclusive(async () => {
      if (isReservedPluginId(pluginId)) {
        throw new IpcError(
          IpcErrorCode.VALIDATION_FAILED,
          `Plugin "${pluginId}" conflicts with a built-in or reserved plugin ID`
        )
      }

      if (params.verifyStagedDigest) {
        const currentDigest = await computeDirectoryDigest(params.fetched.packageRoot)
        if (currentDigest !== params.digest) {
          throw new IpcError(
            IpcErrorCode.VALIDATION_FAILED,
            'Staged plugin package changed since preview; please preview again'
          )
        }
      }

      await this.recoverUninstall(pluginId)
      const packagesRoot = application.getPath('feature.plugins.packages')
      await fs.promises.mkdir(packagesRoot, { recursive: true })

      const finalPackageDir = application.getPath('feature.plugins.packages', pluginId)
      const finalDataDir = application.getPath('feature.plugins.data', pluginId)
      const tmpDest = `${finalPackageDir}.tmp-${randomUUID()}`
      const backupDir = `${finalPackageDir}.bak-${randomUUID()}`
      const previousRow = pluginInstallationService.getById(pluginId)
      // A staged refresh must not resurrect a concurrently uninstalled plugin: fail inside
      // the plugin commit lock instead of creating a fresh installation.
      if (!previousRow && params.expectExistingInstallation) {
        throw new IpcError(
          IpcErrorCode.VALIDATION_FAILED,
          `Plugin "${pluginId}" was uninstalled; refresh aborted instead of recreating it`
        )
      }
      // Overlapping refreshes serialize on this lock, so re-check the checked baseline here:
      // the loser must abort stale instead of overwriting the winner's committed tree.
      if (params.expectedSkillContentHashes) {
        for (const [expectedSkillId, expectedContentHash] of params.expectedSkillContentHashes) {
          const currentSkill = agentGlobalSkillService.getById(expectedSkillId)
          if (!currentSkill || currentSkill.contentHash !== expectedContentHash) {
            // A newer refresh already committed: report stale (like the caller's own
            // revision checks) so the renderer re-checks instead of surfacing a generic failure.
            throw new IpcError(
              skillErrorCodes.REMOTE_STALE,
              `Plugin "${pluginId}" refresh aborted: skill "${expectedSkillId}" baseline changed since it was checked`
            )
          }
        }
      }
      if (previousRow) {
        if (params.isUpgrade === false) {
          throw new IpcError(
            IpcErrorCode.VALIDATION_FAILED,
            `Plugin "${pluginId}" was installed after preview; please preview again to confirm upgrade`
          )
        }
        if (params.allowUpgrade !== true) {
          throw new IpcError(
            IpcErrorCode.VALIDATION_FAILED,
            `Plugin "${pluginId}" is already installed; confirm upgrade via preview before replacing it`
          )
        }
        await this.assertCompatibleUpgradeIdentity(previousRow, params.parsed, params.fetched, {
          // Only a staged refresh of the already-registered package (system-skill Apply /
          // re-import) may carry a bare-SKILL.md author-only change; an ordinary previewed
          // install with a different author is a different package and must not replace it.
          allowBareSkillAuthorChange: params.expectExistingInstallation === true
        })
      }
      const enabled = previousRow ? previousRow.installState === 'installed-enabled' : (params.initialEnabled ?? true)
      const initialMcpEnabled = params.initialMcpEnabled ?? true
      let swapped = false
      let hasBackup = false
      let preparedSkills: PreparedPluginSkillsSync | null = null
      let stagedMcp!: PluginMcpChanges
      let savedRow!: ReturnType<typeof pluginInstallationService.upsertTx>
      let finalParsed!: Awaited<ReturnType<typeof parsePluginPackage>>

      try {
        await copyDirectoryRecursive(params.fetched.packageRoot, tmpDest)

        // Last-moment filesystem re-validation inside the plugin lock: an external edit
        // saved while the package was parsed/copied must abort here, not be swapped away.
        await params.beforeSwapGuard?.()

        if (await this.pathExists(finalPackageDir)) {
          await fs.promises.rename(finalPackageDir, backupDir)
          hasBackup = true
        }
        await fs.promises.rename(tmpDest, finalPackageDir)
        swapped = true

        // The previous tree is now quarantined in `backupDir`: path-based external
        // writers can no longer reach it, so re-validating it here closes the window
        // between `beforeSwapGuard` finishing its reads and the rename above. A throw
        // lands in the catch below, which removes the new package and restores the
        // backup (with any intervening edit) to the installed path.
        if (hasBackup) {
          await params.afterSwapGuard?.(backupDir)
        }

        // Re-parse against the final installed packagePath and pluginDataDir
        finalParsed = await parsePluginPackage(finalPackageDir, {
          pluginDataDir: finalDataDir,
          fallbackName: params.fetched.fallbackName,
          pluginIdOverride: params.pluginIdOverride,
          displayNameOverride: params.displayNameOverride,
          parseMode: params.parseMode
        })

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

        if (params.minProjectedSkills !== undefined && preparedSkills.skills.length < params.minProjectedSkills) {
          throw new IpcError(
            IpcErrorCode.VALIDATION_FAILED,
            `Plugin "${pluginId}" expected at least ${params.minProjectedSkills} projected skill(s), but projected ${preparedSkills.skills.length}`
          )
        }

        // A staged refresh must preserve the expected skill identity inside this lock,
        // before any DB commit, instead of leaving a recreated installation behind.
        if (params.expectedSkillIds && params.expectedSkillIds.length > 0) {
          const projectedIds = new Set(preparedSkills.skills.map((entry) => entry.id))
          for (const expectedId of params.expectedSkillIds) {
            if (!projectedIds.has(expectedId)) {
              throw new IpcError(
                IpcErrorCode.VALIDATION_FAILED,
                `Plugin "${pluginId}" refresh changed skill identity; expected ${expectedId} to be preserved`
              )
            }
          }
        }

        savedRow = application.get('DbService').withWriteTx((tx) => {
          const row = pluginInstallationService.upsertTx(tx, {
            id: pluginId,
            source: params.fetched.sourceKind,
            sourceUrl: params.fetched.sourceUrl,
            commitSha: params.fetched.commitSha,
            version: finalParsed.version,
            digest: params.digest,
            installState: enabled ? 'installed-enabled' : 'installed-disabled'
          })
          pluginComponentService.syncKindTx(tx, pluginId, 'skill', preparedSkills!.componentEntries)
          stagedMcp = applyPluginMcpProjectionTx(tx, pluginId, finalParsed.mcpServers, initialMcpEnabled, {
            preserveServerKeys: finalParsed.rejectedMcpServerKeys
          })
          return row
        })
      } catch (error) {
        this.metadataCache.delete(pluginId)
        await fs.promises.rm(tmpDest, { recursive: true, force: true }).catch(() => {})
        if (swapped) {
          // Preserve post-swap external edits (saved into the published replacement
          // while guards, parsing or projection ran) by merging them into the
          // quarantined backup before deleting the rejected tree, so rollback
          // restores them at the installed path instead of erasing them. Edits that
          // cannot be merged without overwriting a distinct incumbent version (or
          // whose merge fails, e.g. a file-vs-directory path conflict) are not
          // silently dropped: the rejected tree is retained next to the installed
          // path as a `.preserved-` sibling instead of being deleted, and the backup
          // is restored untouched for those paths.
          let retainSwappedTree = false
          if (hasBackup) {
            retainSwappedTree = await preservePostSwapEdits(
              finalPackageDir,
              params.fetched.packageRoot,
              backupDir
            ).catch((preserveError) => {
              logger.warn('Failed to preserve post-swap edits during plugin rollback', {
                pluginId,
                error: preserveError
              })
              return true
            })
          }
          if (!retainSwappedTree) {
            await fs.promises.rm(finalPackageDir, { recursive: true, force: true }).catch(() => {})
          } else {
            const preservedDir = `${finalPackageDir}.preserved-${randomUUID()}`
            const retained = await fs.promises
              .rename(finalPackageDir, preservedDir)
              .then(() => preservedDir)
              .catch(() => null)
            // If the rename itself fails, leave the rejected tree in place: deleting
            // it would destroy the only copy of the unpreserved edit, and the backup
            // restore below is skipped while the installed path is still occupied.
            logger.warn(
              retained
                ? 'Retained rejected plugin package with unpreserved post-swap edits during rollback'
                : 'Failed to retain rejected plugin package during rollback; leaving it in place',
              { pluginId, preservedDir: retained ?? preservedDir }
            )
          }
        }
        if (hasBackup && !(await this.pathExists(finalPackageDir))) {
          await fs.promises.rename(backupDir, finalPackageDir).catch(() => {})
        }
        if (preparedSkills) {
          await preparedSkills.rollback().catch((rollbackError) => {
            logger.warn('Failed to roll back plugin skill projections', { pluginId, error: rollbackError })
          })
          await skillService.relinkPluginSkillMirrors(pluginId).catch((relinkError) => {
            logger.warn('Failed to rebuild plugin skill mirrors after rollback', { pluginId, error: relinkError })
          })
        }
        throw error
      }

      // DB transaction committed above; run post-commit finalization without rolling back committed state.
      await preparedSkills.commit().catch((err) => {
        logger.warn('Failed to finalize plugin skill projection after install', { pluginId, error: err })
      })
      await application
        .get('McpRuntimeService')
        .reconcilePluginServers(pluginId, stagedMcp)
        .catch((err) => {
          logger.warn('Failed to finalize plugin MCP projection after install', { pluginId, error: err })
        })

      if (hasBackup) {
        await fs.promises.rm(backupDir, { recursive: true, force: true }).catch(() => {})
      }

      const realPackageDir = await fs.promises.realpath(finalPackageDir).catch(() => finalPackageDir)
      const metadata = toCatalogMetadata(finalParsed, { pluginRoot: realPackageDir, pluginData: finalDataDir })
      this.verifiedUiPackages.delete(pluginId)
      this.metadataCache.set(pluginId, { digest: savedRow.digest, metadata })
      const catalogItem = buildCatalogItem(savedRow, this.hydrateProjectedIds(pluginId, metadata))
      this.broadcastStateChanged(rowToDescriptorSummary(savedRow))
      logger.info('Installed plugin package', {
        pluginId,
        version: finalParsed.version,
        skills: finalParsed.skills.length,
        mcpServers: finalParsed.mcpServers.length
      })
      return { catalogItem, projectedSkills: preparedSkills.skills }
    })
  }

  getBuiltinAccess(pluginId: string): McpComponentAccess {
    return getBuiltinComponentAccess(pluginId)
  }

  patchBuiltinAccess(pluginId: string, change: ComponentChange): McpComponentAccess {
    const access = patchBuiltinComponentAccess(pluginId, change)
    // Shared tool presets (e.g. automation REPL) can affect another plugin's effective settings.
    application
      .get('IpcApiService')
      .broadcast('plugin.access_changed', { pluginId: change.kind === 'tool' ? undefined : pluginId })
    return access
  }

  private async syncBuiltin(mod: ServerPluginModule) {
    const registry = application.get('PluginRegistryService')
    const enabled = isBuiltinEnabled(mod.id)
    if (builtinPreference(mod.id)) {
      builtinPluginState.syncPreference(mod.id, enabled)
    }
    if (enabled) await registry.activatePlugin(mod.id)
    else await registry.deactivatePlugin(mod.id)
    if (builtinAgentPlugins.some((plugin) => plugin.id === mod.id && plugin.skills.length)) {
      await skillService.setPluginSkillsEnabled(mod.id, enabled)
    }
    return this.broadcastStateChanged(builtinSummary(mod))
  }

  async setEnabled(pluginId: string, enabled: boolean): Promise<PluginDescriptorSummary> {
    let refreshed = false
    const change = this.getPluginLock(pluginId).runExclusive(async () => {
      const builtin = findBuiltin(pluginId)
      if (builtin) {
        const preferences = application.get('PreferenceService')
        const key = builtinPreference(pluginId)
        if (key) {
          if (preferences.get(key) !== enabled) await preferences.set(key, enabled)
        } else {
          builtinPluginState.update(pluginId, { kind: 'plugin', enabled })
        }
        return this.syncBuiltin(builtin)
      }
      const existing = pluginInstallationService.getById(pluginId)
      if (!existing) {
        throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
      }

      this.verifiedUiPackages.delete(pluginId)
      if (existing.source === 'official' && enabled) {
        if (!this.activation) throw new Error('Official plugin trust is unavailable')
        try {
          const client = this.officialClient()
          if (await client.needsCatalogRefresh()) {
            await client.refresh()
            refreshed = true
          }
          const current = await this.activation.enable(existing)
          return this.broadcastStateChanged(this.installedSummary(current))
        } catch (error) {
          this.broadcastOfficial(pluginId)
          throw error
        }
      }
      const nextState = enabled ? 'installed-enabled' : 'installed-disabled'
      application.get('DbService').withWriteTx((tx) => {
        pluginInstallationService.setInstallStateTx(tx, pluginId, nextState)
      })

      if (existing.source === 'official') {
        try {
          await this.activation?.disable(pluginId)
        } catch (error) {
          this.broadcastOfficial(pluginId)
          throw error
        }
        return this.broadcastStateChanged(this.installedSummary({ ...existing, installState: nextState }))
      }
      const updated = pluginInstallationService.getById(pluginId) ?? { ...existing, installState: nextState }
      const summary = this.broadcastStateChanged(rowToDescriptorSummary(updated))
      await Promise.all([
        application.get('McpRuntimeService').reconcilePluginServers(pluginId),
        skillService.setPluginSkillsEnabled(pluginId, enabled)
      ])
      return summary
    })
    // Catalog refresh can revoke another plugin. Release this plugin's lock before acquiring others.
    return change.finally(() => (refreshed ? this.revalidateOfficialPlugins() : undefined))
  }

  clearCache(pluginId: string): { readonly bootId: string; readonly cacheEpoch: number } {
    this.assertAcceptingChanges()
    const registry = application.get('PluginRegistryService')
    if (findBuiltin(pluginId)) {
      return registry.clearPluginCache(pluginId)
    }
    const existing = pluginInstallationService.getById(pluginId)
    if (!existing) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }
    if (existing.source === 'official' && registry.getRuntime(pluginId).runtimeState === 'active') {
      return registry.clearPluginCache(pluginId)
    }
    const cacheEpoch = registry.clearPluginCacheStorage(pluginId)
    try {
      registry.purgePluginCacheDirectory(pluginId)
    } finally {
      registry.broadcastStorageCleared({ pluginId, scope: 'cache', cacheEpoch })
    }
    return { bootId: registry.getClearToken(pluginId).bootId, cacheEpoch }
  }

  async clearData(
    pluginId: string,
    options?: { readonly includeSecrets?: boolean }
  ): Promise<{ readonly bootId: string; readonly cacheEpoch: number }> {
    return await this.getPluginLock(pluginId).runExclusive(async () => {
      const registry = application.get('PluginRegistryService')
      registry.assertProtectedDataPathsReady()
      const builtin = findBuiltin(pluginId)
      if (builtin) {
        let token!: { readonly bootId: string; readonly cacheEpoch: number }
        try {
          token = await registry.clearPluginData(pluginId, options)
        } finally {
          try {
            if (isBuiltinEnabled(pluginId)) await registry.activatePlugin(pluginId)
          } finally {
            this.broadcastStateChanged(builtinSummary(builtin))
          }
        }
        return token
      }
      const existing = pluginInstallationService.getById(pluginId)
      if (!existing) {
        throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
      }
      if (existing.source === 'official' && this.activation?.state(pluginId).runtimeState === 'active') {
        await this.activation.disable(pluginId)
        this.broadcastOfficial(pluginId)
        let cacheEpoch!: number
        try {
          const generation = registry.purgePluginStorage(pluginId, options?.includeSecrets === true)
          cacheEpoch = registry.clearPluginCacheStorage(pluginId)
          registry.broadcastStorageCleared({ pluginId, scope: 'data', generation, cacheEpoch })
          registry.purgePluginCacheDirectory(pluginId)
          await registry.purgePluginDataDirectory(pluginId)
        } finally {
          try {
            await this.activation.enable(existing)
          } finally {
            this.broadcastOfficial(pluginId)
          }
        }
        return { bootId: registry.getClearToken(pluginId).bootId, cacheEpoch }
      }
      if (existing.source === 'official') await registry.retrySetupCleanup(pluginId)
      // A pending rollback may still own the only copy of the data being cleared.
      if (await this.recoverUninstall(pluginId)) await skillService.relinkPluginSkillMirrors(pluginId)
      const stdioCwds = await application.get('McpRuntimeService').stopPluginStdioServers(pluginId)

      const cacheEpoch = registry.clearPluginCacheStorage(pluginId)
      const generation = registry.purgePluginStorage(pluginId, options?.includeSecrets === true)
      try {
        registry.purgePluginCacheDirectory(pluginId)
        await registry.purgePluginDataDirectory(pluginId)

        if (stdioCwds.length > 0) await this.ensurePluginStdioWorkingDirs(pluginId, stdioCwds)
      } finally {
        registry.broadcastStorageCleared({ pluginId, scope: 'data', generation, cacheEpoch })
      }
      return { bootId: registry.getClearToken(pluginId).bootId, cacheEpoch }
    })
  }

  async uninstall(pluginId: string, options?: { readonly cleanupOnly?: boolean }): Promise<void> {
    if (findBuiltin(pluginId)) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Built-in plugin "${pluginId}" cannot be uninstalled`)
    }

    await this.getPluginLock(pluginId).runExclusive(async () => {
      if (options?.cleanupOnly) {
        this.assertAcceptingChanges()
        // A queued retry must never remove a replacement installed by another window.
        if (pluginInstallationService.getById(pluginId)) {
          throw new IpcError(pluginErrorCodes.INSTALLATION_CONFLICT, 'Cannot retry cleanup for an installed plugin')
        }
        await this.finishUninstall(pluginId)
        return
      }
      await this.uninstallLocked(pluginId)
    })
  }

  /**
   * Uninstalls a single skill cleanly: unplugin-backed skills delegate to `skillService.uninstall`,
   * while package-backed skills may remove the wrapper package only after atomic sole-ownership verification.
   */
  async uninstallSkill(skillId: string): Promise<void> {
    const initial = agentGlobalSkillService.getById(skillId)
    if (!initial?.sourcePluginId) {
      await skillService.uninstall(skillId)
      return
    }
    const pluginId = initial.sourcePluginId
    await this.getPluginLock(pluginId).runExclusive(async () => {
      const current = agentGlobalSkillService.getById(skillId)
      if (!current) {
        throw new Error(`Skill not found: ${skillId}`)
      }
      if (!current.sourcePluginId) {
        await skillService.uninstall(skillId)
        return
      }
      if (
        current.sourcePluginId !== pluginId ||
        !(await this.canUninstallStandaloneWrapperSkillLocked(pluginId, current.id))
      ) {
        throw new IpcError(
          IpcErrorCode.VALIDATION_FAILED,
          `Skill "${current.name}" is managed by plugin "${current.sourcePluginId}" and must be uninstalled from Plugins settings`
        )
      }
      await this.uninstallLocked(pluginId)
    })
  }

  private async canUninstallStandaloneWrapperSkillLocked(pluginId: string, skillId: string): Promise<boolean> {
    if (findBuiltin(pluginId)) return false
    if (!pluginInstallationService.getById(pluginId)) return false

    const projectedSkills = agentGlobalSkillService.listBySourcePluginId(pluginId)
    if (projectedSkills.length !== 1 || projectedSkills[0]?.id !== skillId) return false

    const skillComponents = pluginComponentService.listByPluginAndKind(pluginId, 'skill')
    if (skillComponents.length > 1 || skillComponents.some((component) => component.targetId !== skillId)) {
      return false
    }

    if (mcpServerService.listBySourcePluginId(pluginId).length > 0) return false
    if (pluginComponentService.listByPluginAndKind(pluginId, 'mcp').length > 0) return false

    const packageDir = application.getPath('feature.plugins.packages', pluginId)
    const dataDir = application.getPath('feature.plugins.data', pluginId)
    try {
      const parsed = await this.parseInstalledPackage(pluginId, packageDir, dataDir)
      return (
        parsed.manifestSource === 'SKILL.md' &&
        parsed.skills.length === 1 &&
        parsed.mcpServers.length === 0 &&
        (parsed.rejectedMcpServerKeys?.length ?? 0) === 0
      )
    } catch {
      return false
    }
  }

  private async uninstallLocked(pluginId: string): Promise<void> {
    const existing = pluginInstallationService.getById(pluginId)
    const recovered = await this.recoverUninstall(pluginId)
    if (!existing) {
      if (recovered) return
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin "${pluginId}"`)
    }

    application.get('PluginRegistryService').assertProtectedDataPathsReady()
    if (existing.source === 'official') await this.activation?.disable(pluginId)
    for (const [key, preview] of this.officialPreviews)
      if (preview.pkg.release.pluginId === pluginId) this.officialPreviews.delete(key)
    await application
      .get('McpRuntimeService')
      .removePluginServers(pluginId, () =>
        skillService.removePluginSkills(pluginId, (skills) => this.commitUninstall(pluginId, skills))
      )
    if (existing.source === 'official') this.activation?.forgetUninstalled(pluginId)
    this.verifiedUiPackages.delete(pluginId)
    this.metadataCache.delete(pluginId)

    this.broadcastStateChanged({
      id: pluginId,
      version: existing.version ?? '0.0.0',
      builtin: false,
      installState: 'uninstalled',
      runtimeState: 'disposed',
      generation: 0
    })
    if (builtinPluginState.isShadowed(pluginId)) {
      const builtin = getBuiltinServerPlugins().find((mod) => mod.id === pluginId)
      if (builtin && restoreBuiltinPlugin(pluginId)) {
        await this.mountBuiltin(builtin)
        this.broadcastStateChanged(builtinSummary(builtin))
      }
    }
    await this.finishUninstall(pluginId)
    logger.info('Uninstalled plugin package', { pluginId })
  }

  private async finishUninstall(pluginId: string): Promise<void> {
    try {
      await this.recoverUninstall(pluginId)
    } catch (error) {
      throw new IpcError(pluginErrorCodes.CLEANUP_PENDING, error instanceof Error ? error.message : String(error))
    }
  }

  private async recoverPendingUninstalls(): Promise<void> {
    const root = this.uninstallRoot()
    let ids: string[]
    try {
      if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return
      ids = fs.readdirSync(root)
    } catch (error) {
      logger.warn('Failed to inspect pending plugin uninstalls', { error })
      return
    }
    for (const id of ids) {
      if (!PLUGIN_ID_PATTERN.test(id) || id.includes('..')) continue
      try {
        await this.getPluginLock(id).runExclusive(async () => {
          if ((await this.recoverUninstall(id, this.startupPrunes)) && pluginInstallationService.getById(id)) {
            await skillService.relinkPluginSkillMirrors(id)
            await application.get('McpRuntimeService').reconcilePluginServers(id)
          }
        })
      } catch (error) {
        logger.warn('Plugin uninstall recovery pending', { pluginId: id, error })
      }
    }
  }

  private uninstallRoot(): string {
    return application.getPath('feature.plugins.uninstalls')
  }

  private uninstallDir(pluginId: string): string {
    if (!PLUGIN_ID_PATTERN.test(pluginId) || pluginId.includes('..')) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Invalid plugin ID')
    }
    const root = this.uninstallRoot()
    const stat = fs.lstatSync(root, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error('Invalid plugin uninstall root')
    return path.join(root, pluginId)
  }

  private uninstallPaths(dir: string, pluginId: string, skills: readonly InstalledSkill[]) {
    const paths = [
      { live: application.getPath('feature.plugins.data', pluginId), staged: path.join(dir, 'data') },
      { live: application.getPath('feature.plugins.packages', pluginId), staged: path.join(dir, 'package') }
    ]
    for (const skill of skills) {
      if (skill.sourcePluginSkillPath) continue
      paths.push({
        live: skillService.getInstalledSkillDirectory(skill),
        staged: path.join(dir, 'skill-' + encodeURIComponent(skill.id))
      })
    }
    return paths
  }

  private restoreUninstall(dir: string, paths: readonly { live: string; staged: string }[]): void {
    for (const { live, staged } of paths) {
      if (!fs.lstatSync(staged, { throwIfNoEntry: false })) continue
      if (fs.lstatSync(live, { throwIfNoEntry: false })) throw new Error(`Cannot overwrite existing directory: ${live}`)
      fs.mkdirSync(path.dirname(live), { recursive: true })
      fs.renameSync(staged, live)
    }
    fs.rmSync(path.join(dir, 'prune-data'), { force: true })
    fs.rmdirSync(dir)
  }

  // The installation row is the commit marker, including after a crash between renames.
  private async recoverUninstall(pluginId: string, deferPrunes?: Set<string>): Promise<boolean> {
    const dir = this.uninstallDir(pluginId)
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) return false
    if (!stat.isDirectory()) throw new Error('Invalid plugin uninstall directory')
    if (pluginInstallationService.getById(pluginId)) {
      this.restoreUninstall(
        dir,
        this.uninstallPaths(dir, pluginId, agentGlobalSkillService.listBySourcePluginId(pluginId))
      )
    } else {
      if (fs.existsSync(path.join(dir, 'prune-data'))) {
        // Only committed prunes need to wait for workspace providers to register.
        if (deferPrunes) {
          deferPrunes.add(pluginId)
          return false
        }
        await application
          .get('PluginRegistryService')
          .purgePluginDataDirectory(pluginId, { requireProtectedPaths: true })
      }
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
    return true
  }

  private commitUninstall(pluginId: string, skills: readonly InstalledSkill[]): PluginMcpChanges {
    const registry = application.get('PluginRegistryService')
    registry.clearPluginCacheStorage(pluginId)
    registry.purgePluginCacheDirectory(pluginId)
    const dir = this.uninstallDir(pluginId)
    const paths = this.uninstallPaths(dir, pluginId, skills)
    fs.mkdirSync(this.uninstallRoot(), { recursive: true, mode: 0o700 })
    fs.mkdirSync(dir, { mode: 0o700 })
    let changes: PluginMcpChanges
    try {
      for (const { live, staged } of paths) {
        if (!fs.lstatSync(live, { throwIfNoEntry: false })) continue
        // Keep host-owned workspaces in place. Prune siblings only after commit, including on recovery.
        if (staged === path.join(dir, 'data') && registry.getProtectedDataPaths(pluginId).length) {
          fs.writeFileSync(path.join(dir, 'prune-data'), '')
        } else {
          fs.renameSync(live, staged)
        }
      }
      changes = application.get('DbService').withWriteTx((tx) => {
        for (const skill of skills) agentGlobalSkillService.deleteByIdTx(tx, skill.id)
        const mcp = applyPluginMcpProjectionTx(tx, pluginId, [], false)
        pluginStorageService.purgeForPluginTx(tx, pluginId, { includeSecrets: true })
        pluginInstallationService.deleteByIdTx(tx, pluginId)
        return mcp
      })
    } catch (error) {
      this.restoreUninstall(dir, paths)
      throw error
    }
    registry.invalidatePluginSettings(pluginId)
    return changes
  }

  private buildProjectedIdsIndex(): Map<string, ProjectedPluginIdsEntry> {
    const index = new Map<string, ProjectedPluginIdsEntry>()
    const getOrCreate = (pluginId: string): ProjectedPluginIdsEntry => {
      let entry = index.get(pluginId)
      if (!entry) {
        entry = {
          skillIdByComponentKey: new Map(),
          mcpIdByComponentKey: new Map(),
          skillIdByFolderKey: new Map(),
          serverIdByRef: new Map(),
          hasProjectedSkills: false
        }
        index.set(pluginId, entry)
      }
      return entry
    }

    for (const component of pluginComponentService.listAll()) {
      if (!component.targetId) continue
      const entry = getOrCreate(component.pluginId)
      if (component.kind === 'skill') {
        entry.skillIdByComponentKey.set(component.componentKey, component.targetId)
        entry.hasProjectedSkills = true
      } else if (component.kind === 'mcp') {
        entry.mcpIdByComponentKey.set(component.componentKey, component.targetId)
      }
    }

    for (const skill of agentGlobalSkillService.listPluginSkillRefs()) {
      const entry = getOrCreate(skill.sourcePluginId)
      entry.skillIdByFolderKey.set(normalizeFolderKey(skill.folderName), skill.id)
      entry.hasProjectedSkills = true
    }

    for (const server of mcpServerService.listPluginServerRefs()) {
      if (!server.reference) continue
      const entry = getOrCreate(server.sourcePluginId)
      entry.serverIdByRef.set(server.reference, server.id)
    }

    return index
  }

  private hydrateProjectedIds(
    pluginId: string,
    metadata: ResolvedPackageMetadata,
    projectedIndex?: ReadonlyMap<string, ProjectedPluginIdsEntry>
  ): ResolvedPackageMetadata {
    const indexed = projectedIndex?.get(pluginId)
    let skillIdByComponentKey: ReadonlyMap<string, string>
    let mcpIdByComponentKey: ReadonlyMap<string, string>
    let skillIdByFolderKey: ReadonlyMap<string, string>
    let serverIdByRef: ReadonlyMap<string, string>

    if (projectedIndex) {
      if (!indexed) return metadata
      skillIdByComponentKey = indexed.skillIdByComponentKey
      mcpIdByComponentKey = indexed.mcpIdByComponentKey
      skillIdByFolderKey = indexed.skillIdByFolderKey
      serverIdByRef = indexed.serverIdByRef
    } else {
      const components = pluginComponentService.listByPlugin(pluginId)
      skillIdByComponentKey = new Map(
        components.filter((c) => c.kind === 'skill' && c.targetId !== null).map((c) => [c.componentKey, c.targetId!])
      )
      mcpIdByComponentKey = new Map(
        components.filter((c) => c.kind === 'mcp' && c.targetId !== null).map((c) => [c.componentKey, c.targetId!])
      )
      const skillRows = agentGlobalSkillService.listBySourcePluginId(pluginId)
      skillIdByFolderKey = new Map(skillRows.map((row) => [normalizeFolderKey(row.folderName), row.id]))
      const serverRows = mcpServerService.listBySourcePluginId(pluginId)
      serverIdByRef = new Map(serverRows.filter((row) => row.reference).map((row) => [row.reference!, row.id]))
    }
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
    hasProjectedSkillsOverride?: boolean
  ): Promise<ParsedPluginPackage> {
    const hasProjectedSkills =
      hasProjectedSkillsOverride ??
      (pluginComponentService.listByPluginAndKind(pluginId, 'skill').length > 0 ||
        agentGlobalSkillService.listBySourcePluginId(pluginId).length > 0)

    try {
      const parsed = await parsePluginPackage(packageDir, {
        pluginDataDir: dataDir,
        fallbackName: pluginId,
        pluginIdOverride: pluginId
      })
      if (!hasProjectedSkills || (parsed.id === pluginId && parsed.skills.length > 0)) {
        return parsed
      }
    } catch (error) {
      if (!hasProjectedSkills) {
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

  private async officialMetadata(row: InstalledPlugin): Promise<ResolvedPackageMetadata> {
    const previous = this.metadataCache.get(row.id)
    if (previous?.digest === row.digest) return previous.metadata
    const base = { manifestSource: 'plugin.json', skills: [], mcpServers: [], diagnostics: [] }
    try {
      const metadata = { ...base, ...(await readOfficialDisplay(row)) }
      this.metadataCache.set(row.id, { digest: row.digest, metadata })
      return metadata
    } catch (error) {
      logger.warn('Failed to read installed package display', { pluginId: row.id, error })
      return { ...base, display: { displayName: row.id } }
    }
  }

  private async resolveCatalogItem(
    row: InstalledPlugin,
    projectedIndex?: ReadonlyMap<string, ProjectedPluginIdsEntry>
  ): Promise<PluginCatalogItem | null> {
    if (row.source === 'official')
      return {
        ...buildCatalogItem(row, await this.officialMetadata(row)),
        ...this.installedSummary(row)
      }
    const cached = this.metadataCache.get(row.id)
    if (cached && cached.digest === row.digest) {
      return buildCatalogItem(row, this.hydrateProjectedIds(row.id, cached.metadata, projectedIndex))
    }

    const lock = this.getPluginLock(row.id)
    const waitedForLock = lock.isLocked()
    // Serialize cold disk reads per plugin so in-flight swaps/rollbacks cannot poison metadataCache.
    return lock.runExclusive(async () => {
      const current = pluginInstallationService.getById(row.id)
      if (!current) return null

      // Discard the pre-lock snapshot if a concurrent mutation may have updated projected DB rows.
      const effectiveProjectedIndex =
        waitedForLock || current.digest !== row.digest || current.updatedAt !== row.updatedAt
          ? undefined
          : projectedIndex

      const cachedAfterLock = this.metadataCache.get(current.id)
      if (cachedAfterLock && cachedAfterLock.digest === current.digest) {
        return buildCatalogItem(
          current,
          this.hydrateProjectedIds(current.id, cachedAfterLock.metadata, effectiveProjectedIndex)
        )
      }

      const packageDir = application.getPath('feature.plugins.packages', current.id)
      const dataDir = application.getPath('feature.plugins.data', current.id)
      const hasProjectedSkillsOverride = effectiveProjectedIndex
        ? (effectiveProjectedIndex.get(current.id)?.hasProjectedSkills ?? false)
        : undefined
      try {
        const parsed = await this.parseInstalledPackage(current.id, packageDir, dataDir, hasProjectedSkillsOverride)
        const realPackageDir = await fs.promises.realpath(packageDir).catch(() => packageDir)
        const metadata = toCatalogMetadata(parsed, { pluginRoot: realPackageDir, pluginData: dataDir })
        this.metadataCache.set(current.id, { digest: current.digest, metadata })
        return buildCatalogItem(current, this.hydrateProjectedIds(current.id, metadata, effectiveProjectedIndex))
      } catch (error) {
        logger.warn('Failed to parse installed plugin package metadata from disk', {
          pluginId: current.id,
          packageDir,
          error
        })
        return buildCatalogItem(current, {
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
        })
      }
    })
  }

  private async assertCompatibleUpgradeIdentity(
    existingRow: InstalledPlugin,
    incomingParsed: ParsedPluginPackage,
    incomingFetched: FetchedPluginSource,
    options?: { readonly allowBareSkillAuthorChange?: boolean }
  ): Promise<void> {
    const existingPackageDir = application.getPath('feature.plugins.packages', existingRow.id)
    const existingDataDir = application.getPath('feature.plugins.data', existingRow.id)
    let existingParsed: ParsedPluginPackage
    try {
      existingParsed = await this.parseInstalledPackage(existingRow.id, existingPackageDir, existingDataDir)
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
      // A bare SKILL.md package copies the mutable skill `author` frontmatter into
      // developerName. Only a staged refresh of the already-registered package (whose
      // provenance was re-validated by the caller) may treat an author-only change as the
      // same package; an ordinary previewed install by a different author must not
      // silently replace the registered one while keeping its skill id and enablement.
      const isBareSkillPackage =
        options?.allowBareSkillAuthorChange === true &&
        existingParsed.manifestSource === 'SKILL.md' &&
        incomingParsed.manifestSource === 'SKILL.md'
      if (!isBareSkillPackage && existingDev && incomingDev && existingDev !== incomingDev) {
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

  private assertAcceptingChanges(): void {
    if (this.state === LifecycleState.Stopping || this.isStopped || this.isDestroyed) {
      throw new IpcError(IpcErrorCode.INTERNAL, 'Plugin manager is stopping')
    }
  }

  private getPluginLock(pluginId: string): Mutex {
    this.assertAcceptingChanges()
    let lock = this.pluginLocks.get(pluginId)
    if (!lock) {
      lock = new Mutex()
      this.pluginLocks.set(pluginId, lock)
    }
    return lock
  }

  private async expirePendingPreviews(): Promise<void> {
    const now = Date.now()
    for (const [id, entry] of this.officialPreviews) if (entry.expires <= now) this.officialPreviews.delete(id)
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
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  private broadcastStateChanged(summary: PluginDescriptorSummary): PluginDescriptorSummary {
    const cacheEpoch = summary.cacheEpoch ?? application.get('PluginRegistryService').getPluginCacheEpoch(summary.id)
    const update = { ...summary, cacheEpoch, revision: ++this.catalogRevision }
    application.get('IpcApiService').broadcast('plugin.state_changed', update)
    return update
  }
}
