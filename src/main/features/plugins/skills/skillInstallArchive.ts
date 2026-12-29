import * as fs from 'node:fs'
import * as path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import { isOutsidePath } from '@main/utils/file'
import { deleteDirectoryRecursive } from '@main/utils/fileOperations'
import { findAllSkillDirectories, findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'
import { SkillImportError } from '@main/utils/skillErrors'
import {
  assertDirectoryWithinLimits,
  assertNoFoldedPathCollisions as assertNoFoldedPathCollisionsShared,
  extractSafeZip
} from '@main/utils/zipSafety'

const logger = loggerService.withContext('SkillInstallArchive')

/** What one installed skill may weigh — the directory holding SKILL.md is all that reaches the library. */
export const MAX_SKILL_SIZE = 100 * 1024 * 1024 // 100MB
export const MAX_SKILL_FILES = 20_000
/**
 * What may be unpacked while looking for that skill. An archive is routinely a repository zipball
 * carrying one skill plus the whole repository around it, none of which is installed, so this bounds
 * the temp directory rather than the skill.
 */
export const MAX_ARCHIVE_SIZE = 1024 * 1024 * 1024 // 1GB
export const MAX_ARCHIVE_ENTRIES = 50_000

export async function createTempDir(prefix: string): Promise<string> {
  const root = application.getPath('feature.agents.skills.install.temp')
  await fs.promises.mkdir(root, { recursive: true })
  // mkdtemp, not a timestamp: two installs starting in the same millisecond would otherwise share
  // one workspace and delete each other's checkout on cleanup.
  return fs.promises.mkdtemp(path.join(root, `${prefix}-`))
}

export async function safeRemoveDirectory(dirPath: string): Promise<void> {
  try {
    await deleteDirectoryRecursive(dirPath)
  } catch (error) {
    logger.warn('Failed to clean up temp directory', {
      dirPath,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

export async function validateZipFile(zipFilePath: string): Promise<void> {
  const stats = await fs.promises.stat(zipFilePath)
  if (!stats.isFile()) {
    throw new SkillImportError('INVALID_ZIP_FILE', `Not a file: ${zipFilePath}`)
  }
  if (!zipFilePath.toLowerCase().endsWith('.zip')) {
    throw new SkillImportError('INVALID_ZIP_FILE', `Not a ZIP file: ${zipFilePath}`)
  }
}

/**
 * Paths differing only in case or Unicode composition land on one file on macOS and Windows, so the
 * installed content would depend on the platform and on which entry was written last.
 */
export const assertNoFoldedPathCollisions = (paths: readonly string[]): void =>
  assertNoFoldedPathCollisionsShared(paths, 'Skill')

export async function extractZip(zipFilePath: string, destDir: string): Promise<void> {
  await extractSafeZip(zipFilePath, destDir, {
    maxArchiveBytes: MAX_ARCHIVE_SIZE,
    maxEntries: MAX_ARCHIVE_ENTRIES,
    subject: 'Skill'
  })
}

/**
 * Bound what actually gets installed. Every install path converges here once its skill directory
 * is known, so the ceilings measure the skill rather than whatever archive or repository carried
 * it.
 */
export async function assertSkillDirectoryWithinLimits(skillDir: string): Promise<void> {
  await assertDirectoryWithinLimits(skillDir, {
    maxBytes: MAX_SKILL_SIZE,
    maxFiles: MAX_SKILL_FILES,
    subject: 'Skill'
  })
}

async function assertNoSymlinkComponents(repoDir: string, relativePath: string): Promise<void> {
  let current = repoDir
  for (const part of relativePath.split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    const stats = await fs.promises.lstat(current).catch(() => null)
    if (stats?.isSymbolicLink()) {
      throw new Error(`Skill directory path passes through a symlink: ${relativePath}`)
    }
  }
}

export async function resolveSkillDirectory(
  repoDir: string,
  skillName: string | null,
  directoryPath: string | null,
  additionalRootDirs?: ReadonlySet<string>
): Promise<string> {
  if (directoryPath) {
    const resolved = path.resolve(repoDir, directoryPath)
    const relative = path.relative(repoDir, resolved)
    if (isOutsidePath(relative)) {
      throw new Error(`Skill directory path escapes the repository: ${directoryPath}`)
    }
    await assertNoSymlinkComponents(repoDir, relative)
    const skillMdPath = await findSkillMdPath(resolved)
    if (skillMdPath) return validateRepositorySkillDirectory(repoDir, resolved, skillMdPath)

    throw new Error(`No SKILL.md found at the specified skill directory: ${directoryPath}`)
  }

  if (skillName) {
    const descriptors = await listNamedSkillDirectories(repoDir, additionalRootDirs)
    const match = indexSkillsByName(repoDir, descriptors).get(skillName)
    if (match) return validateRepositorySkillDirectory(repoDir, match.folderPath)
    if (match === null) {
      throw new Error(`Multiple SKILL.md files declare the specified skill: ${skillName}`)
    }
    throw new Error(`No SKILL.md found for the specified skill: ${skillName}`)
  }

  const candidates = await findAllSkillDirectories(repoDir, repoDir, { maxDepth: 8 })
  if (candidates.length === 1) {
    return validateRepositorySkillDirectory(repoDir, candidates[0].folderPath)
  }

  if (candidates.length > 0) {
    logger.warn('resolveSkillDirectory: fallback to first candidate', {
      directoryPath,
      skillName,
      candidateCount: candidates.length,
      selected: candidates[0].folderPath
    })
    return validateRepositorySkillDirectory(repoDir, candidates[0].folderPath)
  }

  const rootSkill = await findSkillMdPath(repoDir)
  if (rootSkill) return validateRepositorySkillDirectory(repoDir, repoDir, rootSkill)

  throw new SkillImportError('SKILL_DIRECTORY_NOT_FOUND', `No skill directory found in ${repoDir}`)
}

export async function validateRepositorySkillDirectory(
  repoDir: string,
  skillDir: string,
  knownSkillMdPath?: string
): Promise<string> {
  const [repoRealPath, skillRealPath] = await Promise.all([
    fs.promises.realpath(repoDir),
    fs.promises.realpath(skillDir)
  ])
  const relativeSkillPath = path.relative(repoRealPath, skillRealPath)
  if (isOutsidePath(relativeSkillPath)) {
    throw new Error(`Skill directory resolves outside the repository: ${skillDir}`)
  }

  const skillMdPath = knownSkillMdPath ?? (await findSkillMdPath(skillRealPath))
  if (!skillMdPath) throw new SkillImportError('SKILL_DIRECTORY_NOT_FOUND', `No SKILL.md found in ${skillDir}`)
  const skillMdRealPath = await fs.promises.realpath(skillMdPath)
  const relativeDescriptorPath = path.relative(repoRealPath, skillMdRealPath)
  if (isOutsidePath(relativeDescriptorPath)) {
    throw new Error(`Skill descriptor resolves outside the repository: ${skillMdPath}`)
  }
  return skillRealPath
}

type SkillDescriptor = { name: string; folderPath: string; description?: string }

// Name-based installs prefer visible skills. Duplicates within the winning group remain ambiguous.
export function indexSkillsByName(repoDir: string, descriptors: SkillDescriptor[]) {
  const visible = new Map<string, SkillDescriptor | null>()
  const hidden = new Map<string, SkillDescriptor | null>()
  for (const descriptor of descriptors) {
    const { name, folderPath } = descriptor
    const index = path.relative(repoDir, folderPath).startsWith('.') ? hidden : visible
    index.set(name, index.has(name) ? null : descriptor)
  }
  return new Map([...hidden, ...visible])
}

export async function listNamedSkillDirectories(repoDir: string, additionalRootDirs?: ReadonlySet<string>) {
  const candidates = await findAllSkillDirectories(repoDir, repoDir, {
    maxDepth: 8,
    includeNested: true,
    additionalRootDirs
  })

  const matches: SkillDescriptor[] = []
  for (const candidate of candidates) {
    try {
      const metadata = await parseSkillMetadata(
        candidate.folderPath,
        candidate.sourcePath || path.basename(candidate.folderPath),
        'skills',
        { calculateSize: false }
      )
      matches.push({ folderPath: candidate.folderPath, name: metadata.name, description: metadata.description })
    } catch (error) {
      logger.warn('Failed to parse repository skill candidate', {
        folderPath: candidate.folderPath,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  return matches
}
