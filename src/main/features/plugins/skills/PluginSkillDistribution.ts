import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { application } from '@application'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { loggerService } from '@logger'
import { SkillInstaller } from '@main/ai/skills/SkillInstaller'
import { skillService } from '@main/ai/skills/SkillService'
import { isOutsidePath, isPathInside } from '@main/utils/file'
import { copyDirectoryRecursive } from '@main/utils/fileOperations'
import { directoryExists } from '@main/utils/legacyFile'
import { parseSkillMetadata } from '@main/utils/markdownParser'
import { SkillImportError, SkillRemoteUpdateError } from '@main/utils/skillErrors'
import { normalizeFolderKey, resolvePluginSkillFolderName } from '@main/utils/skillNaming'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'
import { skillErrorCodes } from '@shared/ipc/errors/skill'
import type {
  SkillImportSystemOptions,
  SkillInstallFromDirectoryOptions,
  SkillInstallFromZipOptions,
  SkillInstallOptions,
  SkillRemoteUpdateCheck
} from '@shared/types/skill'
import type { MarketplaceInstallResult, MarketplaceSkillDetail } from '@shared/types/skillMarketplace'
import {
  CHERRY_SKILL_MARKETPLACE_URL,
  marketplaceSkillNamespace,
  marketplaceSkillSource
} from '@shared/utils/cherrySkillMarketplace'
import {
  hasSkillLocalUpdateProvenance,
  hasSkillRemoteUpdateProvenance,
  isSkillDirectoryContentHash,
  isSkillFileSourceUrl,
  parseGithubSkillUrl,
  parseSkillSourceUrl,
  SKILL_DIRECTORY_CONTENT_HASH_PREFIX,
  SKILL_DIRECTORY_CONTENT_HASH_PREFIX_V2
} from '@shared/utils/skillMarketplace'
import { skillInstallIdentity, subscriptionMemberSource } from '@shared/utils/skillSubscription'

import {
  deriveDeterministicPluginId,
  derivePluginIdFromName,
  hasNonAsciiChars,
  sanitizeStagedPackageTree
} from '../package/containment'
import type { PluginManagerService } from '../PluginManagerService'
import type { PluginSkillProjectionOverride } from '../projection/skillProjector'
import {
  downloadMarketplaceSkill,
  downloadSkillPackage,
  getMarketplaceSkill,
  type MarketplacePackagePreview
} from './cherrySkillMarketplace'
import {
  assertSkillDirectoryWithinLimits,
  createTempDir,
  extractZip,
  resolveSkillDirectory,
  safeRemoveDirectory,
  validateZipFile
} from './skillInstallArchive'
import { type FetchedSkill, fetchRemoteSkill } from './skillRemoteSource'

const logger = loggerService.withContext('PluginSkillDistribution')

async function stageSingleSkillTree(sourceDir: string, stagingRoot: string): Promise<string> {
  const pkgDir = path.join(stagingRoot, 'package')
  await copyDirectoryRecursive(sourceDir, pkgDir)
  await sanitizeStagedPackageTree(pkgDir)
  return pkgDir
}

async function assertNotInManagedStorage(canonicalPath: string): Promise<void> {
  const roots = await Promise.all(
    [application.getPath('feature.agents.skills'), application.getPath('feature.plugins.packages')].map((dir) =>
      fs.promises.realpath(dir).catch(() => null)
    )
  )
  for (const managedRoot of roots) {
    if (managedRoot && (canonicalPath === managedRoot || !isOutsidePath(path.relative(managedRoot, canonicalPath)))) {
      throw new Error(`Cannot import skill from managed storage directory: ${canonicalPath}`)
    }
  }
}

const systemSkillInstaller = new SkillInstaller()

function isLegacyContentBaseline(baselineHash: string): boolean {
  return (
    baselineHash.startsWith(SKILL_DIRECTORY_CONTENT_HASH_PREFIX) &&
    !baselineHash.startsWith(SKILL_DIRECTORY_CONTENT_HASH_PREFIX_V2)
  )
}

function hasSupportedSystemFileProvenance(skill: InstalledSkill): boolean {
  return hasSkillLocalUpdateProvenance(skill)
}

/** A local `file:` update source must be a real directory outside the managed roots. */
async function assertLocalUpdateSourceInBounds(canonicalPath: string): Promise<void> {
  const [managedRoot, packagesRoot, mirrorRoot] = await Promise.all(
    [
      application.getPath('feature.agents.skills'),
      application.getPath('feature.plugins.packages'),
      application.getPath('feature.agents.claude.skills')
    ].map((root) => fs.promises.realpath(root).catch(() => path.resolve(root)))
  )
  for (const root of [managedRoot, packagesRoot, mirrorRoot]) {
    if (canonicalPath === root || isPathInside(canonicalPath, root)) {
      throw new SkillRemoteUpdateError(
        skillErrorCodes.REMOTE_UNSUPPORTED,
        'System skill source must live outside the managed skill library'
      )
    }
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

/** Normalize a snapshot's descriptor to the SDK's `SKILL.md` casing before hashing/installing. */
async function normalizeSnapshotDescriptor(snapshotDir: string): Promise<void> {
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
    logger.warn('Failed to normalize snapshot descriptor casing', {
      snapshotDir,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

/**
 * Remove every `.git` entry under `rootDir`, matching the package sanitizer's recursive
 * exclusion semantics (`sanitizeStagedPackageTree`). A checked-out submodule such as
 * `vendor/helper/.git` must not enter the install baseline, or a clean install would
 * report false local edits and Git metadata changes would surface as false updates.
 */
async function removeGitMetadataRecursive(rootDir: string): Promise<void> {
  const entries = await fs.promises.readdir(rootDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name)
    if (entry.name === '.git') {
      await fs.promises.rm(fullPath, { recursive: true, force: true })
      continue
    }
    let isDir = entry.isDirectory()
    if (!isDir && !entry.isSymbolicLink()) {
      try {
        isDir = (await fs.promises.lstat(fullPath)).isDirectory()
      } catch {
        continue
      }
    }
    if (isDir && !entry.isSymbolicLink()) {
      await removeGitMetadataRecursive(fullPath)
    }
  }
}

/**
 * Copy a live `file:` source into a caller-owned temp directory. Every hash, metadata read and
 * install then shares one immutable snapshot instead of re-reading a directory an external sync
 * may mutate mid-update.
 */
async function snapshotLocalSkillSource(canonicalPath: string): Promise<{ snapshotDir: string; tempDir: string }> {
  const maxAttempts = 3
  let lastError: unknown = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const tempDir = await createTempDir('skill-local-update-')
    try {
      const baseName = path.basename(canonicalPath)
      const snapshotDir = path.join(tempDir, baseName && baseName !== '.' && baseName !== '..' ? baseName : 'source')
      await copyDirectoryRecursive(canonicalPath, snapshotDir)
      // `.git` is never installed (the staged package tree strips every `.git` entry
      // recursively, and content hashes exclude `.git` at any depth) so remove all of
      // them from the immutable snapshot with the same semantics. Otherwise the
      // persisted snapshot digest would cover files that never reach the managed copy
      // (e.g. a submodule `vendor/helper/.git`) and Git metadata changes would surface
      // as false updates or false local edits.
      await removeGitMetadataRecursive(snapshotDir)
      await normalizeSnapshotDescriptor(snapshotDir)
      const [snapshotHash, sourceHash] = await Promise.all([
        systemSkillInstaller.computeDirectoryHash(snapshotDir),
        systemSkillInstaller.computeDirectoryHash(canonicalPath)
      ])
      if (snapshotHash !== sourceHash) {
        lastError = new Error(
          `System skill source changed during snapshot (attempt ${attempt}/${maxAttempts}): ${canonicalPath}`
        )
        logger.warn('System skill source drifted during snapshot; retrying', { canonicalPath, attempt })
        await safeRemoveDirectory(tempDir)
        continue
      }
      return { snapshotDir, tempDir }
    } catch (error) {
      await safeRemoveDirectory(tempDir)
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

async function fetchLocalSkillSource(sourceUrl: string): Promise<{
  snapshotDir: string
  tempDir: string
  canonicalPath: string
  sourceUrl: string
}> {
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
  await assertLocalUpdateSourceInBounds(canonicalPath)
  const snapshot = await snapshotLocalSkillSource(canonicalPath)
  return {
    snapshotDir: snapshot.snapshotDir,
    tempDir: snapshot.tempDir,
    canonicalPath,
    sourceUrl: pathToFileURL(canonicalPath).href
  }
}

async function hasNestedGitMetadata(rootDir: string): Promise<boolean> {
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const entry of entries) {
      if (entry.name === '.git') return true
      if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(path.join(dir, entry.name))
    }
  }
  return false
}

interface ManagedTreeInspection {
  readonly contentHash: string
  readonly hasGitMetadata: boolean
}

/**
 * Inspect a managed tree in one traversal: baseline hash and nested `.git` presence
 * from the same reads, so a save landing between a hash pass and a separate `.git`
 * scan cannot slip past either check.
 */
async function inspectManagedTreeOnce(installedDir: string): Promise<ManagedTreeInspection> {
  return systemSkillInstaller.computeContentHashInspection(installedDir)
}

/**
 * Inspect a managed tree twice and require both passes to agree. A single sequential
 * hash reads each file once, so an external save that lands after its file was read
 * (while later files — or a trailing scan — are still being read) is invisible to that
 * pass and would be discarded by the swap that follows. Two agreeing passes prove the
 * observed tree was stable while it was read; any intervening save changes the second
 * pass and aborts as stale instead of being silently overwritten.
 *
 * Scope of the guarantee: this detects saves made through the tree's paths while the
 * passes run. A writer that keeps a file descriptor open across the package rename
 * and writes after the final inspection writes into the renamed-aside inode; path-based
 * hashing cannot observe that write, and on a successful commit the backup holding it
 * is removed. Rollback preservation covers the failed-commit case for path-visible
 * writes (see `preservePostSwapEdits` in PluginManagerService).
 */
async function inspectManagedTreeStable(installedDir: string): Promise<ManagedTreeInspection> {
  const first = await inspectManagedTreeOnce(installedDir)
  const second = await inspectManagedTreeOnce(installedDir)
  if (first.contentHash !== second.contentHash || first.hasGitMetadata !== second.hasGitMetadata) {
    throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
  }
  return second
}

async function inspectionHasLocalChanges(
  installedDir: string,
  inspection: ManagedTreeInspection,
  baselineHash: string
): Promise<boolean> {
  if (inspection.hasGitMetadata) return true
  if (inspection.contentHash === baselineHash) return false
  if (!isLegacyContentBaseline(baselineHash)) return true
  try {
    const legacyCurrentHash = await systemSkillInstaller.computeLegacyContentHash(installedDir)
    return legacyCurrentHash !== baselineHash
  } catch (error) {
    logger.warn('Failed to compute legacy skill baseline for local-change check', {
      error: error instanceof Error ? error.message : String(error)
    })
    return true
  }
}

/**
 * Verify a staged package tree hashes to the checked snapshot digest before it is
 * published with that digest as its expected projection baseline. The staged tree is
 * a sanitized copy of the snapshot (`.git`, symlinks and special files stripped,
 * all excluded from the content hash; descriptor casing already canonicalized and
 * exec bits preserved by the copy), so the hashes must agree exactly — a mismatch
 * means the staged bytes are not the checked bytes and publication must abort
 * instead of persisting a baseline that does not describe the installed tree.
 */
async function assertStagedTreeMatchesExpectedHash(packageRoot: string, expectedContentHash: string): Promise<void> {
  const stagedHash = await systemSkillInstaller.computeContentHash(packageRoot)
  if (stagedHash !== expectedContentHash) {
    throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
  }
}

async function hasManagedLocalChanges(
  installedDir: string,
  currentHash: string,
  baselineHash: string
): Promise<boolean> {
  // `.git` is stripped from packages and excluded from hashes at any depth,
  // so any nested repository is invisible to hash comparison. Treat it as a change.
  try {
    if (await hasNestedGitMetadata(installedDir)) return true
  } catch {
    // Fall through to hash comparison on scan failure.
  }
  if (currentHash === baselineHash) return false
  if (!isLegacyContentBaseline(baselineHash)) return true
  try {
    const legacyCurrentHash = await systemSkillInstaller.computeLegacyContentHash(installedDir)
    if (legacyCurrentHash === baselineHash) return false
  } catch (error) {
    logger.warn('Failed to compute legacy skill baseline for local-change check', {
      error: error instanceof Error ? error.message : String(error)
    })
  }
  return true
}

export async function installRemoteSkill(
  manager: PluginManagerService,
  options: SkillInstallOptions
): Promise<InstalledSkill> {
  const [source, ...rest] = options.installSource.split(':')
  const fetched = await fetchRemoteSkill(source, rest.join(':'))
  try {
    return await installFetchedSkill(manager, fetched)
  } finally {
    await safeRemoveDirectory(fetched.tempDir)
  }
}

export async function installFetchedSkill(
  manager: PluginManagerService,
  fetched: Omit<FetchedSkill, 'tempDir'>
): Promise<InstalledSkill> {
  const stagingRoot = path.join(application.getPath('feature.plugins.staging'), `remote-skill-${randomUUID()}`)

  try {
    const meta = await parseSkillMetadata(fetched.skillDir, path.basename(fetched.skillDir), 'skills')
    const pluginId = deriveDeterministicPluginId('skill', fetched.sourceUrl, meta.name)
    const packageRoot = await stageSingleSkillTree(fetched.skillDir, stagingRoot)
    const { projectedSkills } = await manager.installStagedDirectoryDirect({
      fetched: {
        sourceKind: 'remote',
        sourceUrl: fetched.sourceUrl,
        commitSha: null,
        packageRoot,
        fallbackName: meta.name
      },
      pluginIdOverride: pluginId,
      displayNameOverride: meta.name,
      parseMode: 'skills-only',
      minProjectedSkills: 1,
      allowUpgrade: true
    })
    const installed = projectedSkills[0]
    if (!installed) {
      throw new Error(`Plugin "${pluginId}" did not project a skill for ${fetched.sourceUrl}`)
    }
    fetched.onInstalled?.()
    return installed
  } finally {
    await safeRemoveDirectory(stagingRoot)
  }
}

export async function installSkillFromZip(
  manager: PluginManagerService,
  options: SkillInstallFromZipOptions
): Promise<InstalledSkill> {
  const { zipFilePath } = options
  logger.info('Installing skill from ZIP via plugin pipeline', { zipFilePath })

  await validateZipFile(zipFilePath)
  const canonicalZipPath = await fs.promises.realpath(zipFilePath)
  const sourceUrl = pathToFileURL(canonicalZipPath).href
  const tempDir = await createTempDir('zip-install')
  const stagingRoot = path.join(application.getPath('feature.plugins.staging'), `zip-skill-${randomUUID()}`)

  try {
    await extractZip(canonicalZipPath, tempDir)
    const skillDir = await resolveSkillDirectory(tempDir, null, null)
    await assertSkillDirectoryWithinLimits(skillDir)
    const meta = await parseSkillMetadata(skillDir, path.basename(skillDir), 'skills')
    const pluginId = deriveDeterministicPluginId('skill-zip', canonicalZipPath, meta.name)
    const packageRoot = await stageSingleSkillTree(skillDir, stagingRoot)

    const { projectedSkills } = await manager.installStagedDirectoryDirect({
      fetched: {
        sourceKind: 'archive',
        sourceUrl,
        commitSha: null,
        packageRoot,
        fallbackName: meta.name
      },
      pluginIdOverride: pluginId,
      displayNameOverride: meta.name,
      parseMode: 'skills-only',
      minProjectedSkills: 1,
      allowUpgrade: true
    })
    const installed = projectedSkills[0]
    if (!installed) {
      throw new Error(`Plugin "${pluginId}" did not project a skill from ZIP: ${zipFilePath}`)
    }
    return installed
  } finally {
    await safeRemoveDirectory(tempDir)
    await safeRemoveDirectory(stagingRoot)
  }
}

export async function installSkillFromDirectory(
  manager: PluginManagerService,
  options: SkillInstallFromDirectoryOptions
): Promise<InstalledSkill> {
  const { directoryPath } = options
  logger.info('Installing skill from directory via plugin pipeline', { directoryPath })

  if (!(await directoryExists(directoryPath))) {
    throw new SkillImportError('DIRECTORY_NOT_FOUND', `Directory not found: ${directoryPath}`)
  }

  const canonicalPath = await fs.promises.realpath(directoryPath)
  await assertNotInManagedStorage(canonicalPath)
  // Require SKILL.md directly in directoryPath (no recursive guessing, preserving PluginError contract).
  const meta = await parseSkillMetadata(canonicalPath, path.basename(canonicalPath), 'skills')
  await assertSkillDirectoryWithinLimits(canonicalPath)

  const stagingRoot = path.join(application.getPath('feature.plugins.staging'), `local-skill-${randomUUID()}`)
  try {
    const packageRoot = await stageSingleSkillTree(canonicalPath, stagingRoot)
    const pluginId = deriveDeterministicPluginId('skill-local', canonicalPath, meta.name)
    const { projectedSkills } = await manager.installStagedDirectoryDirect({
      fetched: {
        sourceKind: 'local',
        sourceUrl: pathToFileURL(canonicalPath).href,
        commitSha: null,
        packageRoot,
        fallbackName: meta.name
      },
      pluginIdOverride: pluginId,
      displayNameOverride: meta.name,
      parseMode: 'skills-only',
      minProjectedSkills: 1,
      allowUpgrade: true
    })
    const installed = projectedSkills[0]
    if (!installed) {
      throw new Error(`Plugin "${pluginId}" did not project a skill from directory: ${directoryPath}`)
    }
    return installed
  } finally {
    await safeRemoveDirectory(stagingRoot)
  }
}

export async function importSystemSkill(
  manager: PluginManagerService,
  options: SkillImportSystemOptions
): Promise<InstalledSkill> {
  const canonicalPath = await fs.promises.realpath(options.directoryPath)
  const candidates = await skillService.discoverSystem()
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
    // currently registered skill id. The pair is re-validated below against fresh DB state.
    if (options.allowResync !== true || options.expectedSkillId !== candidate.registeredSkillId) {
      throw new Error(`System skill is already imported: ${candidate.filename}`)
    }
    const resynced = await resyncSystemSkill(
      manager,
      candidate.registeredSkillId,
      canonicalPath,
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

  const stagingRoot = path.join(application.getPath('feature.plugins.staging'), `system-skill-${randomUUID()}`)
  try {
    const packageRoot = await stageSingleSkillTree(canonicalPath, stagingRoot)
    const pluginId = deriveDeterministicPluginId('skill-system', canonicalPath, candidate.filename)
    const sourceUrl = pathToFileURL(canonicalPath).href
    const namespace = candidate.placements[0]?.sourceId ?? null
    const overrides = new Map<string, PluginSkillProjectionOverride>([['.', { sourceUrl, namespace }]])

    const { projectedSkills } = await manager.installStagedDirectoryDirect({
      fetched: {
        sourceKind: 'local',
        sourceUrl,
        commitSha: null,
        packageRoot,
        fallbackName: candidate.name
      },
      pluginIdOverride: pluginId,
      displayNameOverride: candidate.name,
      skillOverrides: overrides,
      parseMode: 'skills-only',
      minProjectedSkills: 1,
      allowUpgrade: true
    })
    const installed = projectedSkills[0]
    if (!installed) {
      throw new Error(`Plugin "${pluginId}" did not project imported system skill: ${candidate.filename}`)
    }
    logger.info('System skill installed via plugin pipeline', {
      pluginId,
      skillId: installed.id,
      folderName: installed.folderName,
      directoryPath: canonicalPath
    })
    return installed
  } finally {
    await safeRemoveDirectory(stagingRoot)
  }
}

/**
 * Re-read a system skill's source folder and replace the managed copy in place.
 * The skill id (and therefore every `agent_skill` row) is preserved; only files,
 * projected metadata and the install baseline change. An explicit user action, so
 * managed-copy edits are unconditionally replaced by the source folder.
 */
async function resyncSystemSkill(
  manager: PluginManagerService,
  skillId: string,
  canonicalPath: string,
  expectedSkillId?: string
): Promise<InstalledSkill> {
  if (expectedSkillId !== undefined && expectedSkillId !== skillId) {
    throw new Error(`System skill re-import mismatch: ${skillId}`)
  }
  const skill = agentGlobalSkillService.getById(skillId)
  if (!skill) throw new Error(`Skill not found: ${skillId}`)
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
  // Fresh registration check: another view may have uninstalled or re-pointed
  // this origin after the pre-lock discovery. Refuse to overwrite an unrelated registration.
  // Compare the same way as the persisted-origin check above: `canonicalPath` is
  // realpath-normalized, so a raw `fileURLToPath` spelling that traverses a symlink
  // (symlinked home, `/tmp` on macOS, ...) must be realpath-resolved before comparing,
  // otherwise a duplicate registration of the same folder slips past this guard.
  let freshByOrigin: ReturnType<typeof agentGlobalSkillService.list>[number] | undefined
  for (const entry of agentGlobalSkillService.list()) {
    if (!isSkillFileSourceUrl(entry.sourceUrl)) continue
    let rawPath: string
    try {
      rawPath = fileURLToPath(entry.sourceUrl!)
    } catch {
      continue
    }
    if (rawPath === canonicalPath) {
      freshByOrigin = entry
      break
    }
    try {
      if ((await fs.promises.realpath(rawPath)) === canonicalPath) {
        freshByOrigin = entry
        break
      }
    } catch {
      // Unresolvable origin cannot be this folder; keep scanning.
    }
  }
  if (freshByOrigin && freshByOrigin.id !== skillId) {
    throw new Error(`System skill is already imported: ${freshByOrigin.folderName}`)
  }
  await assertLocalUpdateSourceInBounds(canonicalPath)

  // Snapshot the live source so metadata, the install baseline and the published files all come
  // from one immutable copy. Reading the live directory directly would let a concurrent external
  // sync change it between the hash and the install.
  const snapshot = await snapshotLocalSkillSource(canonicalPath)
  try {
    const metadata = await parseSkillMetadata(snapshot.snapshotDir, path.basename(canonicalPath), 'skills')
    const contentHash = await systemSkillInstaller.computeContentHash(snapshot.snapshotDir)

    if (!skill.sourcePluginId) {
      // Legacy `source: 'system'` row stored directly in `Data/Skills`: replace the managed
      // copy in place via the installer so the skill id and `agent_skill` rows survive.
      // Publish under the shared skill mutation lock so a scoped reconcile cannot observe
      // the `rename(dest, .bak)` → recreate window as `ENOENT` and prune the row.
      const destPath = path.join(application.getPath('feature.agents.skills'), skill.folderName)
      return await skillService.runSkillMutationExclusive(async () => {
        // Re-validate inside the lock: another view may have uninstalled or re-pointed
        // this origin after the pre-lock discovery. Refuse to overwrite an unrelated
        // registration and do not recreate a missing skill.
        const lockedSkill = agentGlobalSkillService.getById(skillId)
        if (!lockedSkill || lockedSkill.id !== skillId || lockedSkill.sourcePluginId) {
          throw new Error(`System skill is no longer registered for re-sync: ${skill.folderName}`)
        }
        if (lockedSkill.sourceUrl) {
          try {
            const persistedPath = await fs.promises.realpath(fileURLToPath(lockedSkill.sourceUrl))
            if (persistedPath !== canonicalPath) {
              throw new Error(`System skill source changed: ${lockedSkill.folderName}`)
            }
          } catch (error) {
            if (error instanceof Error && error.message.startsWith('System skill source changed')) throw error
            throw new Error(`System skill source is unavailable: ${lockedSkill.folderName}`)
          }
        }
        const prepared = await systemSkillInstaller.prepareInstall(
          snapshot.snapshotDir,
          destPath,
          lockedSkill.contentHash
        )
        let databaseUpdated = false
        const previous = { ...lockedSkill }
        try {
          await skillService.linkMirror(lockedSkill.folderName, { throwOnError: true })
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
              namespace: lockedSkill.namespace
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
                  name: previous.name,
                  description: previous.description,
                  author: previous.author,
                  version: previous.version,
                  tags: previous.sourceTags,
                  contentHash: previous.contentHash,
                  sourceUrl: previous.sourceUrl,
                  namespace: previous.namespace
                })
              })
            } catch (recoveryError) {
              recoveryErrors.push(recoveryError)
            }
          }
          await skillService
            .linkMirror(lockedSkill.folderName, { throwOnError: true })
            .catch((recoveryError) => recoveryErrors.push(recoveryError))
          if (recoveryErrors.length > 0) {
            throw new AggregateError(
              [error, ...recoveryErrors],
              `Failed to apply and restore system re-sync: ${skillId}`
            )
          }
          throw error
        }
      })
    }

    // Plugin-backed system skill (`source: 'plugin'`, `skill-system-*`): reinstall the same
    // plugin id so the projection preserves the skill id and per-agent enablement.
    const stagingRoot = path.join(application.getPath('feature.plugins.staging'), `system-resync-${randomUUID()}`)
    try {
      const packageRoot = await stageSingleSkillTree(snapshot.snapshotDir, stagingRoot)
      await assertStagedTreeMatchesExpectedHash(packageRoot, contentHash)
      const pluginId = skill.sourcePluginId
      const sourceUrl = pathToFileURL(canonicalPath).href
      const namespace = skill.namespace ?? null
      const overrides = new Map<string, PluginSkillProjectionOverride>([
        [
          skill.sourcePluginSkillPath ?? '.',
          // Persist the checked snapshot digest as the baseline in the projection
          // transaction itself: no post-publication corrective write exists whose
          // failure could leave a post-publication edit adopted as the baseline.
          { sourceUrl, namespace, existingSkillId: skill.id, matchByProvenance: true, expectedContentHash: contentHash }
        ]
      ])
      const { projectedSkills } = await manager.installStagedDirectoryDirect({
        fetched: {
          sourceKind: 'local',
          sourceUrl,
          commitSha: null,
          packageRoot,
          fallbackName: metadata.name
        },
        pluginIdOverride: pluginId,
        displayNameOverride: metadata.name,
        skillOverrides: overrides,
        parseMode: 'skills-only',
        minProjectedSkills: 1,
        allowUpgrade: true,
        expectExistingInstallation: true,
        expectedSkillIds: [skill.id],
        expectedSkillContentHashes: new Map([[skill.id, skill.contentHash]])
      })
      // Require the expected installation identity: accepting a fallback with a new id
      // would resurrect an uninstalled skill as a successful re-sync.
      const updated = projectedSkills.find((entry) => entry.id === skill.id)
      if (!updated) {
        throw new Error(`Plugin "${pluginId}" did not project re-synced system skill: ${skill.folderName}`)
      }
      return agentGlobalSkillService.getById(updated.id) ?? updated
    } finally {
      await safeRemoveDirectory(stagingRoot)
    }
  } finally {
    await safeRemoveDirectory(snapshot.tempDir)
  }
}

interface CollectionInstallMember {
  readonly path: string
  readonly name: string
  readonly skillDir: string
  readonly sourceUrl: string
  readonly namespace: string | null
  readonly existing?: InstalledSkill
}

async function detectProjectedSkillConflict(pluginId: string, skillFolderId: string): Promise<string | null> {
  const desired = resolvePluginSkillFolderName(pluginId, skillFolderId)
  const folderKey = normalizeFolderKey(desired)
  const catalogMatch = agentGlobalSkillService.listAll().find((s) => normalizeFolderKey(s.folderName) === folderKey)
  if (catalogMatch && catalogMatch.sourcePluginId !== pluginId) {
    return `Folder name "${desired}" is already used by a ${catalogMatch.source} skill; refusing to overwrite it with a plugin install.`
  }
  const skillsRoot = application.getPath('feature.agents.skills')
  const entries = await fs.promises.readdir(skillsRoot).catch(() => [] as string[])
  const diskEntry = entries.find((name) => normalizeFolderKey(name) === folderKey)
  if (!catalogMatch && diskEntry) {
    return `Skill folder "${desired}" conflicts with an existing library directory "${diskEntry}".`
  }
  return null
}

function buildCollectionMemberDirName(member: CollectionInstallMember, usedDirs: Set<string>): string {
  const leaf = member.path.split('/').filter(Boolean).at(-1) ?? member.name
  let dirName = derivePluginIdFromName(leaf)
  const hasNonAsciiSlugLoss = hasNonAsciiChars(leaf) && !/^[a-z0-9.-]+$/i.test(leaf.trim())
  if (dirName === 'plugin' || hasNonAsciiSlugLoss || usedDirs.has(dirName.toLowerCase())) {
    dirName = deriveDeterministicPluginId('s', member.path || member.sourceUrl, member.name)
  }
  let suffixIndex = 2
  const base = dirName
  while (usedDirs.has(dirName.toLowerCase())) {
    const suffix = `-${suffixIndex++}`
    dirName = derivePluginIdFromName(`${base.slice(0, 64 - suffix.length)}${suffix}`)
  }
  usedDirs.add(dirName.toLowerCase())
  return dirName
}

async function installCollectionPackage(params: {
  readonly manager: PluginManagerService
  readonly pluginId: string
  readonly displayName: string
  readonly packageSourceUrl: string
  readonly members: readonly CollectionInstallMember[]
}): Promise<MarketplaceInstallResult> {
  const result: MarketplaceInstallResult = {
    members: params.members.map(({ path: memberPath, name }) => ({ path: memberPath, name })),
    installed: [],
    alreadyInstalled: [],
    failed: []
  }

  const preservedExisting: CollectionInstallMember[] = []
  const stagedCandidates: CollectionInstallMember[] = []

  for (const member of params.members) {
    if (member.existing) {
      result.alreadyInstalled.push(member.existing)
      if (member.existing.sourcePluginId === params.pluginId) {
        preservedExisting.push(member)
      }
      continue
    }
    try {
      await parseSkillMetadata(member.skillDir, path.basename(member.skillDir), 'skills')
      stagedCandidates.push(member)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      result.failed.push({ path: member.path, name: member.name, error: message })
      logger.warn('Failed to prepare marketplace skill member', {
        pluginId: params.pluginId,
        member: member.path,
        error: message
      })
    }
  }

  if (stagedCandidates.length === 0) {
    return result
  }

  // Isolate single-member conflict when staging a collection before committing atomically.
  const membersToCommit: CollectionInstallMember[] = [...preservedExisting]
  const usedSingleFallbackIds = new Set<string>()
  for (const member of preservedExisting) {
    buildCollectionMemberDirName(member, usedSingleFallbackIds)
  }
  const totalCount = stagedCandidates.length + preservedExisting.length
  for (const candidate of stagedCandidates) {
    const tentativeSkillId =
      totalCount === 1 ? params.pluginId : buildCollectionMemberDirName(candidate, new Set(usedSingleFallbackIds))
    const conflict = await detectProjectedSkillConflict(params.pluginId, tentativeSkillId)
    if (conflict) {
      result.failed.push({ path: candidate.path, name: candidate.name, error: conflict })
      logger.warn('Skipping conflicting marketplace skill member', {
        pluginId: params.pluginId,
        member: candidate.path,
        error: conflict
      })
      continue
    }
    if (totalCount > 1) {
      usedSingleFallbackIds.add(tentativeSkillId.toLowerCase())
    }
    membersToCommit.push(candidate)
  }

  // When conflict filtering leaves one new member, installCollectionPackage stages it at packageRoot (folder = pluginId).
  if (totalCount > 1 && membersToCommit.length === 1 && !membersToCommit[0].existing) {
    const surviving = membersToCommit[0]
    const rootConflict = await detectProjectedSkillConflict(params.pluginId, params.pluginId)
    if (rootConflict) {
      result.failed.push({ path: surviving.path, name: surviving.name, error: rootConflict })
      logger.warn('Skipping conflicting surviving marketplace skill member', {
        pluginId: params.pluginId,
        member: surviving.path,
        error: rootConflict
      })
      membersToCommit.length = 0
    }
  }

  const newToCommit = membersToCommit.filter((m) => !m.existing)
  if (newToCommit.length === 0) {
    return result
  }

  const stagingRoot = path.join(application.getPath('feature.plugins.staging'), `collection-${randomUUID()}`)
  try {
    const packageRoot = path.join(stagingRoot, 'package')
    const skillOverrides = new Map<string, PluginSkillProjectionOverride>()

    if (membersToCommit.length === 1) {
      const only = membersToCommit[0]
      const sourceDir = only.existing ? skillService.getInstalledSkillDirectory(only.existing) : only.skillDir
      await copyDirectoryRecursive(sourceDir, packageRoot)
      await sanitizeStagedPackageTree(packageRoot)
      skillOverrides.set('.', {
        sourceUrl: only.sourceUrl,
        namespace: only.namespace,
        ...(only.existing?.sourcePluginId === params.pluginId ? { existingSkillId: only.existing.id } : {}),
        matchByProvenance: true
      })
    } else {
      const usedDirs = new Set<string>()
      for (const member of membersToCommit) {
        const relDir = buildCollectionMemberDirName(member, usedDirs)
        const destDir = path.join(packageRoot, relDir)
        const sourceDir =
          member.existing && fs.existsSync(skillService.getInstalledSkillDirectory(member.existing))
            ? skillService.getInstalledSkillDirectory(member.existing)
            : member.skillDir
        await copyDirectoryRecursive(sourceDir, destDir)
        await sanitizeStagedPackageTree(destDir)
        skillOverrides.set(relDir, {
          sourceUrl: member.sourceUrl,
          namespace: member.namespace,
          ...(member.existing?.sourcePluginId === params.pluginId ? { existingSkillId: member.existing.id } : {}),
          matchByProvenance: true
        })
      }
    }

    const { projectedSkills } = await params.manager.installStagedDirectoryDirect({
      fetched: {
        sourceKind: 'remote',
        sourceUrl: params.packageSourceUrl,
        commitSha: null,
        packageRoot,
        fallbackName: params.displayName
      },
      pluginIdOverride: params.pluginId,
      displayNameOverride: params.displayName,
      skillOverrides,
      parseMode: 'skills-only',
      minProjectedSkills: membersToCommit.length,
      allowUpgrade: true
    })

    const preservedIds = new Set(preservedExisting.map((m) => m.existing?.id).filter((id): id is string => Boolean(id)))
    const projectedById = new Map(projectedSkills.map((s) => [s.id, s]))
    for (let i = 0; i < result.alreadyInstalled.length; i++) {
      const refreshed = projectedById.get(result.alreadyInstalled[i].id)
      if (refreshed) {
        result.alreadyInstalled[i] = refreshed
      }
    }

    const alreadyUrls = new Set(preservedExisting.map((m) => m.sourceUrl))
    for (const projected of projectedSkills) {
      if (!preservedIds.has(projected.id) && (!projected.sourceUrl || !alreadyUrls.has(projected.sourceUrl))) {
        result.installed.push(projected)
      }
    }
    return result
  } finally {
    await safeRemoveDirectory(stagingRoot)
  }
}

export async function installMarketplaceSkill(
  manager: PluginManagerService,
  id: string,
  memberPaths?: string[],
  preview?: MarketplacePackagePreview
): Promise<MarketplaceInstallResult> {
  const skill = await getMarketplaceSkill(id)
  const namespace = marketplaceSkillNamespace(id)
  const downloaded = await (preview?.take(skill) ?? downloadMarketplaceSkill(skill))
  const displayName = skill.name.en || id
  const pluginId = deriveDeterministicPluginId('cherryin', id, displayName)

  try {
    const selection = memberPaths && new Set(memberPaths)
    const manifest = downloaded.directories.map(({ path, name, description }) => ({ path, name, description }))
    if (
      selection &&
      (!selection.size ||
        selection.size !== memberPaths?.length ||
        manifest.filter((m) => selection.has(m.path)).length !== selection.size)
    )
      throw new Error('Invalid marketplace member selection')
    const existing = await skillService.list()
    const members: CollectionInstallMember[] = downloaded.directories.map((dir) => {
      const sourceUrl = marketplaceSkillSource(id, dir.path)
      const matched = existing.find(
        (entry) =>
          (entry.source === 'marketplace' || Boolean(entry.sourcePluginId)) &&
          entry.namespace === namespace &&
          entry.sourceUrl === sourceUrl
      )
      return {
        path: dir.path,
        name: dir.name,
        skillDir: dir.skillDir,
        sourceUrl,
        namespace,
        existing: matched
      }
    })

    // A plugin upgrade replaces its package, so previously installed members must be staged too.
    const result = await installCollectionPackage({
      manager,
      pluginId,
      displayName,
      packageSourceUrl: `${CHERRY_SKILL_MARKETPLACE_URL}/api/skills/${encodeURIComponent(id)}`,
      members: selection ? members.filter((m) => m.existing || selection.has(m.path)) : members
    })
    return { ...result, members: manifest }
  } finally {
    await safeRemoveDirectory(downloaded.tempDir)
  }
}

export async function installSubscriptionSkill(
  manager: PluginManagerService,
  skill: MarketplaceSkillDetail
): Promise<MarketplaceInstallResult> {
  const source = skill.subscription!
  // Claude Code Marketplace plugin entries point at a GitHub repo/subdir rather than a single SKILL.md blob.
  if (source.kind === 'github' && !parseGithubSkillUrl(source.url)) {
    const installedCatalog = await manager.installPackageDirect(
      { kind: 'url', target: source.url },
      { allowUpgrade: false, initialMcpEnabled: false }
    )
    const projected = (await skillService.list()).filter((entry) => entry.sourcePluginId === installedCatalog.id)
    return {
      members: projected.map((entry) => ({
        path: entry.sourcePluginSkillPath ?? '',
        name: entry.name
      })),
      installed: projected,
      alreadyInstalled: [],
      failed: []
    }
  }
  const namespace = 'subscription:' + createHash('sha256').update(skillInstallIdentity(source.url)).digest('hex')
  const fetched = source.kind === 'github' ? await fetchRemoteSkill('github', source.url) : null
  const downloaded = fetched ? null : await downloadSkillPackage(source.url)
  const directories = fetched
    ? [{ path: '', name: skill.name.en, skillDir: fetched.skillDir }]
    : downloaded!.directories
  const displayName = skill.name.en || source.url
  const pluginId = deriveDeterministicPluginId('sub', skillInstallIdentity(source.url), displayName)

  try {
    const existing = await skillService.list()
    const members: CollectionInstallMember[] = directories.map((dir) => {
      const memberSourceUrl = fetched?.sourceUrl ?? subscriptionMemberSource(skill, dir.path)
      const matched = existing.find(
        (entry) =>
          (entry.source === 'marketplace' || Boolean(entry.sourcePluginId)) &&
          entry.sourceUrl &&
          skillInstallIdentity(entry.sourceUrl) === skillInstallIdentity(memberSourceUrl)
      )
      return {
        path: dir.path,
        name: dir.name,
        skillDir: dir.skillDir,
        sourceUrl: memberSourceUrl,
        namespace: source.kind === 'zip' ? namespace : null,
        existing: matched
      }
    })

    return await installCollectionPackage({
      manager,
      pluginId,
      displayName,
      packageSourceUrl: source.url,
      members
    })
  } finally {
    await safeRemoveDirectory(fetched?.tempDir ?? downloaded!.tempDir)
  }
}

function createRemoteRevision(input: {
  skillId: string
  sourceUrl: string
  baselineHash: string
  currentHash: string
  remoteHash: string
}): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

function hasSupportedRemoteUpdateProvenance(skill: InstalledSkill): boolean {
  if (!hasSkillRemoteUpdateProvenance(skill)) return false
  return parseSkillSourceUrl(skill.sourceUrl!)?.sourceRegistry !== 'clawhub.ai'
}

async function fetchRemoteSkillBySourceUrl(sourceUrl: string) {
  const parsed = parseSkillSourceUrl(sourceUrl)
  if (!parsed) {
    throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_UNSUPPORTED, 'Skill source URL is not installable')
  }
  const [source, ...identifier] = parsed.installSource.split(':')
  return fetchRemoteSkill(source, identifier.join(':'))
}

/**
 * Heal a stale `directory-sha256:` baseline to its `directory-sha256-v2:` successor only when
 * the persisted row still carries the expected baseline and the managed tree already matches
 * the source. Runs under the skill mutation lock so an older Check that read the old tree
 * cannot overwrite a newer baseline committed by a concurrent Apply: the fresh identity and
 * baseline check fails and the write is skipped, keeping Check effectively read-only.
 */
async function healBaselineIfManagedMatches(
  skillId: string,
  expectedBaseline: string,
  remoteHash: string
): Promise<boolean> {
  try {
    return await skillService.runSkillMutationExclusive(async () => {
      const fresh = agentGlobalSkillService.getById(skillId)
      if (!fresh || fresh.contentHash !== expectedBaseline) return false
      let freshCurrentHash: string
      try {
        freshCurrentHash = await systemSkillInstaller.computeContentHash(skillService.getInstalledSkillDirectory(fresh))
      } catch {
        return false
      }
      if (freshCurrentHash !== remoteHash) return false
      agentGlobalSkillService.update(skillId, { contentHash: remoteHash })
      return true
    })
  } catch (error) {
    logger.warn('Failed to heal skill baseline after format migration', { skillId, error })
    return false
  }
}

export async function checkLegacySkillRemoteUpdate(skillId: string): Promise<SkillRemoteUpdateCheck> {
  const skill = agentGlobalSkillService.getById(skillId)
  if (!skill) throw new Error(`Skill not found: ${skillId}`)
  if (hasSupportedSystemFileProvenance(skill)) {
    return checkSystemFileSkillUpdate(skill)
  }
  // System ownership is classified before provenance validation so a system row with a
  // missing or non-file origin reports `missing_provenance` (AC2) instead of `not_remote`.
  if (skill.source === 'system' || (skill.source === 'plugin' && skill.sourcePluginId?.startsWith('skill-system-'))) {
    return { state: 'unsupported', reason: 'missing_provenance' }
  }
  if (skill.source !== 'marketplace' || skill.sourcePluginId) {
    return { state: 'unsupported', reason: 'not_remote' }
  }
  if (!hasSupportedRemoteUpdateProvenance(skill)) {
    return { state: 'unsupported', reason: 'missing_provenance' }
  }

  const fetched = await fetchRemoteSkillBySourceUrl(skill.sourceUrl!)
  try {
    const installedDir = skillService.getInstalledSkillDirectory(skill)
    const [currentHash, remoteHash, metadata] = await Promise.all([
      skillService.computeDirectoryContentHash(installedDir),
      skillService.computeDirectoryContentHash(fetched.skillDir),
      parseSkillMetadata(fetched.skillDir, skill.folderName, 'skills')
    ])
    // A pre-migration `directory-sha256:` baseline never equals a `directory-sha256-v2:`
    // hash, so an unchanged upstream would otherwise report `available` with false
    // `localChanges`. Compare in the baseline's format: an unchanged source with an
    // edited managed copy stays `up_to_date` with `localChanges:true` instead of
    // offering a destructive overwrite.
    if (isLegacyContentBaseline(skill.contentHash)) {
      try {
        const [legacyCurrentHash, legacyRemoteHash] = await Promise.all([
          systemSkillInstaller.computeLegacyContentHash(installedDir),
          systemSkillInstaller.computeLegacyContentHash(fetched.skillDir)
        ])
        if (legacyRemoteHash === skill.contentHash) {
          if (legacyCurrentHash !== skill.contentHash) {
            // Managed copy edited, source unchanged. Heal the stale baseline when the
            // managed tree already matches the source in the new format; otherwise stay
            // `up_to_date` with edits preserved.
            if (remoteHash === currentHash) {
              await healBaselineIfManagedMatches(skillId, skill.contentHash, remoteHash)
              return { state: 'up_to_date', localChanges: false, remoteVersion: metadata.version ?? null }
            }
            return { state: 'up_to_date', localChanges: true, remoteVersion: metadata.version ?? null }
          }
          // Untouched legacy install: heal to the new baseline when the trees agree,
          // otherwise stay `up_to_date` without edits.
          if (remoteHash === currentHash) {
            await healBaselineIfManagedMatches(skillId, skill.contentHash, remoteHash)
          }
          return { state: 'up_to_date', localChanges: false, remoteVersion: metadata.version ?? null }
        }
      } catch (error) {
        logger.warn('Failed to compare legacy marketplace baseline for update check', {
          skillId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
    const localChanges = await hasManagedLocalChanges(installedDir, currentHash, skill.contentHash)
    if (remoteHash === skill.contentHash) {
      return { state: 'up_to_date', localChanges, remoteVersion: metadata.version ?? null }
    }
    return {
      state: 'available',
      localChanges,
      remoteVersion: metadata.version ?? null,
      revision: createRemoteRevision({
        skillId,
        sourceUrl: skill.sourceUrl!,
        baselineHash: skill.contentHash,
        currentHash,
        remoteHash
      })
    }
  } finally {
    await safeRemoveDirectory(fetched.tempDir)
  }
}

async function checkSystemFileSkillUpdate(skill: InstalledSkill): Promise<SkillRemoteUpdateCheck> {
  if (!isSkillFileSourceUrl(skill.sourceUrl) || !isSkillDirectoryContentHash(skill.contentHash)) {
    return { state: 'unsupported', reason: 'missing_provenance' }
  }
  const fetched = await fetchLocalSkillSource(skill.sourceUrl!)
  try {
    const installedDir = skillService.getInstalledSkillDirectory(skill)
    const [currentHash, remoteHash, metadata] = await Promise.all([
      systemSkillInstaller.computeContentHash(installedDir),
      systemSkillInstaller.computeContentHash(fetched.snapshotDir),
      parseSkillMetadata(fetched.snapshotDir, skill.folderName, 'skills')
    ])
    if (isLegacyContentBaseline(skill.contentHash)) {
      try {
        const [remoteLegacyHash, legacyCurrentHash] = await Promise.all([
          systemSkillInstaller.computeLegacyContentHash(fetched.snapshotDir),
          systemSkillInstaller.computeLegacyContentHash(installedDir)
        ])
        if (remoteLegacyHash === skill.contentHash && legacyCurrentHash !== skill.contentHash) {
          if (remoteHash !== currentHash) {
            return { state: 'up_to_date', localChanges: true, remoteVersion: metadata.version ?? null }
          }
          // Fall through to healing below: casing-only rename, stale baseline.
        }
      } catch (error) {
        logger.warn('Failed to compare legacy skill baseline for update check', {
          skillId: skill.id,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
    if (remoteHash === skill.contentHash) {
      const localChanges = currentHash !== skill.contentHash
      return { state: 'up_to_date', localChanges, remoteVersion: metadata.version ?? null }
    }
    if (remoteHash === currentHash) {
      // Stale baseline healing: managed tree already matches the source, so persist the
      // new baseline instead of offering a false overwrite prompt. Conditional on the
      // original identity and baseline under the mutation lock (see helper).
      await healBaselineIfManagedMatches(skill.id, skill.contentHash, remoteHash)
      return { state: 'up_to_date', localChanges: false, remoteVersion: metadata.version ?? null }
    }
    const localChanges = await hasManagedLocalChanges(installedDir, currentHash, skill.contentHash)
    return {
      state: 'available',
      localChanges,
      remoteVersion: metadata.version ?? null,
      revision: createRemoteRevision({
        skillId: skill.id,
        sourceUrl: skill.sourceUrl!,
        baselineHash: skill.contentHash,
        currentHash,
        remoteHash
      })
    }
  } finally {
    await safeRemoveDirectory(fetched.tempDir)
  }
}

export async function applyLegacySkillRemoteUpdate(options: {
  skillId: string
  revision: string
  overwriteLocalChanges: boolean
}): Promise<InstalledSkill> {
  const skill = agentGlobalSkillService.getById(options.skillId)
  if (!skill) throw new Error(`Skill not found: ${options.skillId}`)
  if (hasSupportedSystemFileProvenance(skill)) {
    return applySystemFileSkillUpdate(options, skill)
  }
  if (!hasSupportedRemoteUpdateProvenance(skill) || skill.sourcePluginId) {
    throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_UNSUPPORTED, 'Skill has no supported remote source')
  }

  const fetched = await fetchRemoteSkillBySourceUrl(skill.sourceUrl!)
  try {
    const [remoteHash, metadata] = await Promise.all([
      skillService.computeDirectoryContentHash(fetched.skillDir),
      parseSkillMetadata(fetched.skillDir, skill.folderName, 'skills')
    ])

    return await skillService.applyVerifiedRemoteUpdate({
      skillId: options.skillId,
      expectedSourceUrl: skill.sourceUrl!,
      expectedContentHash: skill.contentHash,
      expectedRevision: options.revision,
      overwriteLocalChanges: options.overwriteLocalChanges,
      fetchedSkillDir: fetched.skillDir,
      fetchedSourceUrl: fetched.sourceUrl,
      remoteHash,
      metadata,
      createRevision: createRemoteRevision
    })
  } finally {
    await safeRemoveDirectory(fetched.tempDir)
  }
}

async function applySystemFileSkillUpdate(
  options: { skillId: string; revision: string; overwriteLocalChanges: boolean },
  skill: InstalledSkill
): Promise<InstalledSkill> {
  const fetched = await fetchLocalSkillSource(skill.sourceUrl!)
  try {
    const [remoteHash, metadata] = await Promise.all([
      systemSkillInstaller.computeContentHash(fetched.snapshotDir),
      parseSkillMetadata(fetched.snapshotDir, skill.folderName, 'skills')
    ])
    const initialIsLegacyBaseline = isLegacyContentBaseline(skill.contentHash)
    const remoteLegacyHash = initialIsLegacyBaseline
      ? await systemSkillInstaller.computeLegacyContentHash(fetched.snapshotDir)
      : null
    const expectedSourceUrl = skill.sourceUrl!
    const expectedBaseline = skill.contentHash

    // All revision, provenance and overwrite validation runs inside the skill mutation
    // lock, re-reading the registration and managed hash in the same locked operation
    // that publishes. A competing editor save (FileEditService) that completes after an
    // earlier check must change the managed hash and revision, so it is rejected as
    // stale instead of silently overwritten.
    if (!skill.sourcePluginId) {
      // Legacy `source: 'system'` row stored directly in `Data/Skills`.
      return await skillService.runSkillMutationExclusive(async () => {
        const lockedSkill = agentGlobalSkillService.getById(options.skillId)
        if (
          !lockedSkill ||
          lockedSkill.sourcePluginId ||
          !hasSupportedSystemFileProvenance(lockedSkill) ||
          lockedSkill.sourceUrl !== expectedSourceUrl ||
          lockedSkill.contentHash !== expectedBaseline
        ) {
          throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update provenance changed')
        }
        try {
          const persistedPath = await fs.promises.realpath(fileURLToPath(lockedSkill.sourceUrl))
          if (persistedPath !== fetched.canonicalPath) {
            throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update provenance changed')
          }
        } catch (error) {
          if (error instanceof SkillRemoteUpdateError) throw error
          throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update provenance changed')
        }
        await assertLocalUpdateSourceInBounds(fetched.canonicalPath)

        const lockedDir = skillService.getInstalledSkillDirectory(lockedSkill)
        const lockedCurrentHash = await systemSkillInstaller.computeContentHash(lockedDir)
        const lockedRevision = createRemoteRevision({
          skillId: options.skillId,
          sourceUrl: lockedSkill.sourceUrl,
          baselineHash: lockedSkill.contentHash,
          currentHash: lockedCurrentHash,
          remoteHash
        })
        if (lockedRevision !== options.revision || remoteHash === lockedSkill.contentHash) {
          throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
        }
        if (
          remoteLegacyHash !== null &&
          remoteLegacyHash === lockedSkill.contentHash &&
          isLegacyContentBaseline(lockedSkill.contentHash)
        ) {
          const legacyCurrentHash = await systemSkillInstaller.computeLegacyContentHash(lockedDir)
          if (legacyCurrentHash !== lockedSkill.contentHash && remoteHash !== lockedCurrentHash) {
            throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
          }
        }
        const lockedLocalChanges = await hasManagedLocalChanges(lockedDir, lockedCurrentHash, lockedSkill.contentHash)
        if (lockedLocalChanges && !options.overwriteLocalChanges) {
          throw new SkillRemoteUpdateError(
            skillErrorCodes.REMOTE_LOCAL_CHANGES,
            'Skill has local changes that require explicit overwrite'
          )
        }
        const lockedSnapshotHash = await systemSkillInstaller.computeContentHash(fetched.snapshotDir)
        if (lockedSnapshotHash !== remoteHash) {
          throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
        }

        // Publish under the same lock so a scoped reconcile cannot observe the
        // `rename(dest, .bak)` → recreate window as `ENOENT` and prune the row.
        const destPath = path.join(application.getPath('feature.agents.skills'), lockedSkill.folderName)
        const prepared = await systemSkillInstaller.prepareInstall(
          fetched.snapshotDir,
          destPath,
          lockedSkill.contentHash
        )
        let databaseUpdated = false
        const previous = { ...lockedSkill }
        try {
          await skillService.linkMirror(lockedSkill.folderName, { throwOnError: true })
          application.get('DbService').withWriteTx((tx) => {
            agentGlobalSkillService.updateTx(tx, lockedSkill.id, {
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
          const updated = agentGlobalSkillService.getById(lockedSkill.id)
          if (!updated) throw new Error(`Skill disappeared after remote update: ${options.skillId}`)
          await prepared.commit()
          agentGlobalSkillService.notifySkillProjectionChange(lockedSkill.id)
          return updated
        } catch (error) {
          const recoveryErrors: unknown[] = []
          await prepared.rollback().catch((recoveryError) => recoveryErrors.push(recoveryError))
          if (databaseUpdated) {
            try {
              application.get('DbService').withWriteTx((tx) => {
                agentGlobalSkillService.updateTx(tx, lockedSkill.id, {
                  name: previous.name,
                  description: previous.description,
                  author: previous.author,
                  version: previous.version,
                  tags: previous.sourceTags,
                  sourceUrl: previous.sourceUrl,
                  contentHash: previous.contentHash
                })
              })
            } catch (recoveryError) {
              recoveryErrors.push(recoveryError)
            }
          }
          await skillService
            .linkMirror(lockedSkill.folderName, { throwOnError: true })
            .catch((recoveryError) => recoveryErrors.push(recoveryError))
          if (recoveryErrors.length > 0) {
            throw new AggregateError(
              [error, ...recoveryErrors],
              `Failed to apply and restore remote Skill update: ${options.skillId}`
            )
          }
          throw error
        }
      })
    }

    // Plugin-backed system skill: validate under the skill lock, then publish without
    // holding it. Holding it across installStagedDirectoryDirect deadlocks
    // (skill -> plugin -> skill, async-mutex is non-reentrant). Uninstall resurrection
    // and overlapping-Apply regressions are blocked inside the plugin commit lock via
    // expectExistingInstallation and the expected baseline content hash.
    const validated = await skillService.runSkillMutationExclusive(async () => {
      const lockedSkill = agentGlobalSkillService.getById(options.skillId)
      if (
        !lockedSkill ||
        !hasSupportedSystemFileProvenance(lockedSkill) ||
        !lockedSkill.sourcePluginId ||
        lockedSkill.sourceUrl !== expectedSourceUrl ||
        lockedSkill.contentHash !== expectedBaseline
      ) {
        throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update provenance changed')
      }
      try {
        const persistedPath = await fs.promises.realpath(fileURLToPath(lockedSkill.sourceUrl))
        if (persistedPath !== fetched.canonicalPath) {
          throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update provenance changed')
        }
      } catch (error) {
        if (error instanceof SkillRemoteUpdateError) throw error
        throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update provenance changed')
      }
      await assertLocalUpdateSourceInBounds(fetched.canonicalPath)
      const lockedDir = skillService.getInstalledSkillDirectory(lockedSkill)
      const lockedInspection = await inspectManagedTreeOnce(lockedDir)
      const lockedCurrentHash = lockedInspection.contentHash
      const lockedRevision = createRemoteRevision({
        skillId: options.skillId,
        sourceUrl: lockedSkill.sourceUrl,
        baselineHash: lockedSkill.contentHash,
        currentHash: lockedCurrentHash,
        remoteHash
      })
      if (lockedRevision !== options.revision || remoteHash === lockedSkill.contentHash) {
        throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
      }
      const lockedLocalChanges = await inspectionHasLocalChanges(lockedDir, lockedInspection, lockedSkill.contentHash)
      if (lockedLocalChanges && !options.overwriteLocalChanges) {
        throw new SkillRemoteUpdateError(
          skillErrorCodes.REMOTE_LOCAL_CHANGES,
          'Skill has local changes that require explicit overwrite'
        )
      }
      const lockedSnapshotHash = await systemSkillInstaller.computeContentHash(fetched.snapshotDir)
      if (lockedSnapshotHash !== remoteHash) {
        throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
      }
      return {
        skillId: lockedSkill.id,
        folderName: lockedSkill.folderName,
        namespace: lockedSkill.namespace ?? null,
        sourcePluginId: lockedSkill.sourcePluginId,
        sourcePluginSkillPath: lockedSkill.sourcePluginSkillPath ?? '.',
        sourceUrl: lockedSkill.sourceUrl,
        contentHash: lockedSkill.contentHash
      }
    })

    const manager = application.get('PluginManagerService')
    const stagingRoot = path.join(application.getPath('feature.plugins.staging'), `system-update-${randomUUID()}`)
    try {
      const packageRoot = await stageSingleSkillTree(fetched.snapshotDir, stagingRoot)
      await assertStagedTreeMatchesExpectedHash(packageRoot, remoteHash)
      // No post-staging managed-tree re-validation pass here: it repeated the early
      // locked check without adding a guarantee the final guards (inside the plugin
      // commit lock, immediately before and immediately after the swap) do not
      // already provide. An editor save during staging is caught by those stable
      // guards instead. The staged-tree hash check above only proves the checked
      // snapshot digest describes the bytes about to be published as the baseline.
      const overrides = new Map<string, PluginSkillProjectionOverride>([
        [
          validated.sourcePluginSkillPath,
          {
            sourceUrl: fetched.sourceUrl,
            namespace: validated.namespace,
            existingSkillId: validated.skillId,
            matchByProvenance: true,
            // Persist the checked snapshot digest as the baseline in the projection
            // transaction itself: no post-publication corrective write exists whose
            // failure could leave a post-publication edit adopted as the baseline.
            expectedContentHash: remoteHash
          }
        ]
      ])
      let swapGuardInspection: ManagedTreeInspection | null = null
      const { projectedSkills } = await manager.installStagedDirectoryDirect({
        fetched: {
          sourceKind: 'local',
          sourceUrl: fetched.sourceUrl,
          commitSha: null,
          packageRoot,
          fallbackName: metadata.name
        },
        pluginIdOverride: validated.sourcePluginId,
        displayNameOverride: metadata.name,
        skillOverrides: overrides,
        parseMode: 'skills-only',
        minProjectedSkills: 1,
        allowUpgrade: true,
        expectExistingInstallation: true,
        expectedSkillIds: [validated.skillId],
        expectedSkillContentHashes: new Map([[validated.skillId, validated.contentHash]]),
        // Re-validate the managed tree inside the plugin commit lock, immediately before
        // the package swap, with a STABLE inspection: two agreeing hash+`.git` passes.
        // A single pass reads each file once, so an external save landing after its
        // file was read (while later files are hashed) would pass the revision check
        // on the stale digest and then be discarded by the swap. The double pass
        // changes digest if the tree moved during the guard, aborting as stale.
        // No skill lock is taken here: this already runs under the plugin lock, and the
        // projection below re-acquires the skill lock in the same plugin->skill order.
        beforeSwapGuard: async () => {
          const fresh = agentGlobalSkillService.getById(options.skillId)
          if (
            !fresh ||
            fresh.id !== validated.skillId ||
            !fresh.sourcePluginId ||
            fresh.sourcePluginId !== validated.sourcePluginId ||
            fresh.sourceUrl !== expectedSourceUrl ||
            fresh.contentHash !== expectedBaseline
          ) {
            throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update provenance changed')
          }
          const freshDir = skillService.getInstalledSkillDirectory(fresh)
          const freshInspection = await inspectManagedTreeStable(freshDir)
          swapGuardInspection = freshInspection
          const freshRevision = createRemoteRevision({
            skillId: options.skillId,
            sourceUrl: fresh.sourceUrl,
            baselineHash: fresh.contentHash,
            currentHash: freshInspection.contentHash,
            remoteHash
          })
          if (freshRevision !== options.revision || remoteHash === fresh.contentHash) {
            throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
          }
          const freshLocalChanges = await inspectionHasLocalChanges(freshDir, freshInspection, fresh.contentHash)
          if (freshLocalChanges && !options.overwriteLocalChanges) {
            throw new SkillRemoteUpdateError(
              skillErrorCodes.REMOTE_LOCAL_CHANGES,
              'Skill has local changes that require explicit overwrite'
            )
          }
        },
        // Validate the quarantined previous tree after the rename-aside, still inside
        // the plugin commit lock and before any DB commit: this closes the remaining
        // window between the before-swap guard's last read and the rename. An edit
        // that landed in that window travelled with the old tree into the backup, so
        // its stable digest (or a newly appeared `.git`) differs from the guard's
        // inspection and aborts here — the manager then restores the backup, edit
        // included, instead of deleting it after commit. Path-based writers can no
        // longer reach the backup path after the rename, and the double pass also
        // catches a writer still holding the old tree open during this inspection.
        afterSwapGuard: async (previousPackageDir) => {
          const fresh = agentGlobalSkillService.getById(options.skillId)
          if (
            !fresh ||
            fresh.id !== validated.skillId ||
            !fresh.sourcePluginId ||
            fresh.sourcePluginId !== validated.sourcePluginId ||
            fresh.sourceUrl !== expectedSourceUrl ||
            fresh.contentHash !== expectedBaseline
          ) {
            throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update provenance changed')
          }
          const backupSkillDir =
            validated.sourcePluginSkillPath === '.'
              ? previousPackageDir
              : path.join(previousPackageDir, validated.sourcePluginSkillPath)
          const backupInspection = await inspectManagedTreeStable(backupSkillDir)
          const backupRevision = createRemoteRevision({
            skillId: options.skillId,
            sourceUrl: fresh.sourceUrl,
            baselineHash: fresh.contentHash,
            currentHash: backupInspection.contentHash,
            remoteHash
          })
          if (
            backupRevision !== options.revision ||
            remoteHash === fresh.contentHash ||
            (swapGuardInspection !== null && backupInspection.hasGitMetadata !== swapGuardInspection.hasGitMetadata)
          ) {
            throw new SkillRemoteUpdateError(skillErrorCodes.REMOTE_STALE, 'Skill update check is stale')
          }
          const backupLocalChanges = await inspectionHasLocalChanges(
            backupSkillDir,
            backupInspection,
            fresh.contentHash
          )
          if (backupLocalChanges && !options.overwriteLocalChanges) {
            throw new SkillRemoteUpdateError(
              skillErrorCodes.REMOTE_LOCAL_CHANGES,
              'Skill has local changes that require explicit overwrite'
            )
          }
        }
      })
      const updated = projectedSkills.find((entry) => entry.id === validated.skillId)
      if (!updated) {
        throw new Error(
          `Plugin "${validated.sourcePluginId}" did not project updated system skill: ${validated.folderName}`
        )
      }
      const applied = agentGlobalSkillService.getById(updated.id)
      if (!applied) throw new Error(`Skill disappeared after remote update: ${options.skillId}`)
      return applied
    } finally {
      await safeRemoveDirectory(stagingRoot)
    }
  } finally {
    await safeRemoveDirectory(fetched.tempDir).catch(() => {})
  }
}
