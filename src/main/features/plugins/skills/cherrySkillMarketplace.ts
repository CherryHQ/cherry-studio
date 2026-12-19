import * as fs from 'node:fs/promises'
import * as path from 'node:path'

import { net } from 'electron'
import StreamZip from 'node-stream-zip'
import * as z from 'zod'

import { application } from '@application'
import { findAllSkillDirectories, parseSkillMetadata } from '@main/utils/markdownParser'
import { fetchRemoteFile } from '@main/utils/remoteFetch'
import { normalizeFolderKey, sanitizeFolderName } from '@main/utils/skillNaming'
import {
  CherrySkillDetailSchema,
  CherrySkillPageSchema,
  type CherrySkill,
  type MarketplaceSkillDetail,
  type MarketplaceSkillPage
} from '@shared/types/skillMarketplace'
import {
  CHERRY_SKILL_MARKETPLACE_URL,
  marketplaceRevision,
  summarizeMarketplaceSkill
} from '@shared/utils/cherrySkillMarketplace'

import {
  assertSkillDirectoryWithinLimits,
  createTempDir,
  extractZip,
  MAX_ARCHIVE_SIZE,
  safeRemoveDirectory,
  validateRepositorySkillDirectory
} from './skillInstallArchive'
import { SkillPackagePreview } from './SkillPackagePreview'

const MAX_MARKETPLACE_JSON_BYTES = 16 * 1024 * 1024

async function readMarketplace<T>(url: string, read: (response: Response) => Promise<T>, timeout = 15_000): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const response = await net.fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`CherryIN HTTP ${response.status}`)
    return await read(response)
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

async function readMarketplaceJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('Empty CherryIN response')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_MARKETPLACE_JSON_BYTES) throw new Error('CherryIN response exceeds the size limit')
      chunks.push(value)
    }
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, size)))
  } finally {
    // readMarketplace aborts the request on every exit, including an oversized body.
    reader.releaseLock()
  }
}

const cachedMembersSchema = z
  .array(z.object({ path: z.string(), name: z.string(), description: z.string().optional() }))
  .nonempty()

export function createMarketplacePreview() {
  return new SkillPackagePreview(marketplaceRevision, downloadMarketplaceSkill)
}

export type MarketplacePackagePreview = ReturnType<typeof createMarketplacePreview>

function summarizeSkill(skill: CherrySkill, cachedMembers?: Record<string, unknown>) {
  const cached = cachedMembers ?? application.get('CacheService').getPersist('skill.marketplace.members')
  const members = cachedMembersSchema.safeParse(cached?.[marketplaceRevision(skill)])
  return summarizeMarketplaceSkill(skill, members.success ? members.data : undefined)
}

export async function listMarketplaceSkills(input: { offset: number; limit: number }): Promise<MarketplaceSkillPage> {
  const url = new URL('/api/skills', CHERRY_SKILL_MARKETPLACE_URL)
  url.searchParams.set('limit', String(input.limit))
  url.searchParams.set('offset', String(input.offset))
  url.searchParams.set('sort', 'popular')
  const page = await readMarketplace(url.href, async (response) =>
    CherrySkillPageSchema.parse(await readMarketplaceJson(response))
  )
  const cachedMembers = application.get('CacheService').getPersist('skill.marketplace.members')
  return { items: page.items.map((skill) => summarizeSkill(skill, cachedMembers)), pagination: page.pagination }
}

export async function getMarketplaceSkill(
  id: string,
  preview?: MarketplacePackagePreview
): Promise<MarketplaceSkillDetail> {
  const skill = await readMarketplace(
    `${CHERRY_SKILL_MARKETPLACE_URL}/api/skills/${encodeURIComponent(id)}`,
    async (response) => CherrySkillDetailSchema.parse(await readMarketplaceJson(response))
  )
  if (skill.id !== id) throw new Error('CherryIN skill is unavailable')
  const detail = { ...summarizeSkill(skill), longDescription: skill.longDescription }
  if (!preview || !detail.hasPackage || detail.membersKnown) return detail
  await preview.inspect(detail)
  return { ...summarizeSkill(skill), longDescription: skill.longDescription }
}

// Check the archive before extraction: Windows may otherwise overwrite case-colliding entries.
async function validatePortableArchive(file: string): Promise<void> {
  const zip = new StreamZip.async({ file })
  try {
    const paths = new Map<string, string>()
    for (const entry of Object.values(await zip.entries())) {
      if (((entry.attr >>> 16) & 0o170000) === 0o120000) throw new Error('Skill packages cannot contain symlinks')
      const parts = entry.name.replace(/\/$/, '').split('/')
      for (let length = 1; length <= parts.length; length++) {
        const part = parts[length - 1]
        if (
          !part ||
          part === '.' ||
          part === '..' ||
          /[\p{Cc}\\:<>"|?*]/u.test(part) ||
          /[. ]$/.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
        )
          throw new Error(`Unsupported skill package path: ${entry.name}`)
        const prefix = parts.slice(0, length).join('/')
        const key = prefix.normalize('NFC').toLowerCase()
        if (paths.has(key) && paths.get(key) !== prefix) throw new Error(`Conflicting skill package path: ${prefix}`)
        paths.set(key, prefix)
      }
    }
  } finally {
    await zip.close()
  }
}

export async function downloadSkillPackage(url: string, collection = false) {
  const tempDir = await createTempDir('skill-package')
  try {
    const zipPath = path.join(tempDir, 'package.zip')
    await fetchRemoteFile(url, zipPath, { timeoutMs: 60_000, maxBytes: MAX_ARCHIVE_SIZE, maxRedirects: 5 })
    await validatePortableArchive(zipPath)
    const contentDir = path.join(tempDir, 'content')
    await fs.mkdir(contentDir)
    await extractZip(zipPath, contentDir)
    const candidates = await findAllSkillDirectories(contentDir, contentDir)
    if (!candidates.length) throw new Error('Skill package contains no skills')
    const isCollection = candidates.length > 1 || (collection && candidates[0].sourcePath !== '')
    const directories: Array<MarketplaceSkillDetail['members'][number] & { skillDir: string }> = []
    const folderNames = new Set<string>()
    for (const candidate of candidates) {
      const memberPath = isCollection ? candidate.sourcePath.split(path.sep).join('/') : ''
      let skillDir = await validateRepositorySkillDirectory(contentDir, candidate.folderPath)
      await assertSkillDirectoryWithinLimits(skillDir)
      const metadata = await parseSkillMetadata(skillDir, memberPath, 'skills', { calculateSize: false })
      const folderName = sanitizeFolderName(isCollection ? metadata.filename : metadata.name)
      const folderKey = normalizeFolderKey(folderName)
      if (!folderName || folderNames.has(folderKey)) throw new Error(`Conflicting skill folder: ${folderName}`)
      folderNames.add(folderKey)
      if (!isCollection) {
        const stagedDir = path.join(tempDir, 'staged', folderName)
        await fs.mkdir(path.dirname(stagedDir))
        await fs.rename(skillDir, stagedDir)
        skillDir = stagedDir
      }
      directories.push({
        path: memberPath,
        name: metadata.name,
        ...(isCollection && metadata.description ? { description: metadata.description } : {}),
        skillDir
      })
    }
    return { tempDir, directories }
  } catch (error) {
    await safeRemoveDirectory(tempDir)
    throw error
  }
}

export async function downloadMarketplaceSkill(skill: MarketplaceSkillDetail) {
  if (!skill.hasPackage) throw new Error('CherryIN skill has no installable package')
  const downloaded = await downloadSkillPackage(
    CHERRY_SKILL_MARKETPLACE_URL + '/api/skills/' + encodeURIComponent(skill.id) + '/download',
    skill.tags.includes('collection')
  )
  try {
    const cache = application.get('CacheService')
    const entries = { ...cache.getPersist('skill.marketplace.members') }
    const prefix = JSON.stringify(skill.id) + ':'
    for (const key of Object.keys(entries)) if (key === skill.id || key.startsWith(prefix)) delete entries[key]
    entries[marketplaceRevision(skill)] = downloaded.directories.map(({ path, name, description }) => ({
      path,
      name,
      description
    }))
    cache.setPersist('skill.marketplace.members', entries)
    return downloaded
  } catch (error) {
    await safeRemoveDirectory(downloaded.tempDir)
    throw error
  }
}
