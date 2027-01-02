import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { application } from '@application'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { loggerService } from '@logger'
import { skillService } from '@main/ai/skills/SkillService'
import { isOutsidePath } from '@main/utils/file'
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
  hasSkillRemoteUpdateProvenance,
  parseGithubSkillUrl,
  parseRepositorySkillSource,
  parseSkillSourceUrl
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

function resolveRemoteSkillPluginId(
  fetched: Pick<FetchedSkill, 'sourceUrl' | 'aliasSourceUrls'>,
  skillName: string
): string {
  const primaryId = deriveDeterministicPluginId('skill', fetched.sourceUrl, skillName)
  if (pluginInstallationService.getById(primaryId)) return primaryId

  const aliases = fetched.aliasSourceUrls ?? []
  for (const aliasUrl of aliases) {
    const aliasId = deriveDeterministicPluginId('skill', aliasUrl, skillName)
    if (pluginInstallationService.getById(aliasId)) return aliasId
  }

  const candidateKeys = new Set(
    [fetched.sourceUrl, ...aliases].flatMap((url) => {
      const parsed = parseSkillSourceUrl(url)
      const repoSource = parsed ? parseRepositorySkillSource(parsed.installSource) : null
      return repoSource?.registry === 'skills.sh' ? [repoSource.key] : []
    })
  )
  if (!candidateKeys.size) return primaryId

  const matchingRow = pluginInstallationService.listAll().find((row) => {
    if (row.source !== 'remote' || !row.sourceUrl) return false
    const parsed = parseSkillSourceUrl(row.sourceUrl)
    const repoSource = parsed ? parseRepositorySkillSource(parsed.installSource) : null
    return Boolean(repoSource?.registry === 'skills.sh' && candidateKeys.has(repoSource.key))
  })
  return matchingRow?.id ?? primaryId
}

export async function installFetchedSkill(
  manager: PluginManagerService,
  fetched: Omit<FetchedSkill, 'tempDir'>
): Promise<InstalledSkill> {
  const stagingRoot = path.join(application.getPath('feature.plugins.staging'), `remote-skill-${randomUUID()}`)

  try {
    const meta = await parseSkillMetadata(fetched.skillDir, path.basename(fetched.skillDir), 'skills')
    const pluginId = resolveRemoteSkillPluginId(fetched, meta.name)
    const packageRoot = await stageSingleSkillTree(fetched.skillDir, stagingRoot)
    const { projectedSkills } = await manager.installStagedDirectoryDirect({
      fetched: {
        sourceKind: 'remote',
        sourceUrl: fetched.sourceUrl,
        ...(fetched.aliasSourceUrls?.length ? { equivalentSourceUrls: fetched.aliasSourceUrls } : {}),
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
    // Extraction roots are random. Use the archive stem as a label, never as a filesystem component.
    const rootName = skillDir === (await fs.promises.realpath(tempDir)) ? path.parse(canonicalZipPath).name : undefined
    const meta = await parseSkillMetadata(skillDir, path.basename(skillDir), 'skills', { fallbackName: rootName })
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
      ...(rootName && { skillOverrides: new Map([['.', { fallbackName: rootName }]]) }),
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
    const existingPluginId = await manager.findMatchingLocalStandaloneSkillPluginId({
      canonicalSourcePath: canonicalPath,
      declaredName: meta.declaredName,
      developerName: meta.author
    })
    const pluginId = existingPluginId ?? deriveDeterministicPluginId('skill-local', canonicalPath, meta.name)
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
      allowUpgrade: existingPluginId !== null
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
  if (candidate.registeredSkillId) {
    throw new Error(`System skill is already imported: ${candidate.filename}`)
  }
  if (candidate.status === 'conflict') {
    throw new Error(`A different skill already uses the folder name: ${candidate.filename}`)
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
      { kind: 'url', target: source.url, preserveGithubRef: source.preserveGithubRef },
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

export async function checkLegacySkillRemoteUpdate(skillId: string): Promise<SkillRemoteUpdateCheck> {
  const skill = agentGlobalSkillService.getById(skillId)
  if (!skill) throw new Error(`Skill not found: ${skillId}`)
  if (skill.source !== 'marketplace' || skill.sourcePluginId) {
    return { state: 'unsupported', reason: 'not_remote' }
  }
  if (!hasSupportedRemoteUpdateProvenance(skill)) {
    return { state: 'unsupported', reason: 'missing_provenance' }
  }

  const fetched = await fetchRemoteSkillBySourceUrl(skill.sourceUrl!)
  try {
    const [currentHash, remoteHash, metadata] = await Promise.all([
      skillService.computeDirectoryContentHash(skillService.getInstalledSkillDirectory(skill)),
      skillService.computeDirectoryContentHash(fetched.skillDir),
      parseSkillMetadata(fetched.skillDir, skill.folderName, 'skills')
    ])
    const localChanges = currentHash !== skill.contentHash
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

export async function applyLegacySkillRemoteUpdate(options: {
  skillId: string
  revision: string
  overwriteLocalChanges: boolean
}): Promise<InstalledSkill> {
  const skill = agentGlobalSkillService.getById(options.skillId)
  if (!skill) throw new Error(`Skill not found: ${options.skillId}`)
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
