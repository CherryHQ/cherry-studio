import { createHash } from 'node:crypto'
import * as path from 'node:path'

import type { MarketplaceSkillDetail } from '@shared/types/skillMarketplace'
import { encodeGithubPath, isValidGitRef } from '@shared/utils/skillMarketplace'
import { normalizeSubscriptionUrl, skillInstallIdentity } from '@shared/utils/skillSubscription'

export interface ClaudeMarketplaceBaseRepo {
  owner: string
  repo: string
  ref: string
  namespace?: 'heads' | 'tags'
  subpath?: string
}

const GITHUB_SEGMENT_RE = /^[a-zA-Z0-9_.-]+$/
const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isValidGithubSegment(segment: string): boolean {
  return Boolean(segment) && segment !== '.' && segment !== '..' && GITHUB_SEGMENT_RE.test(segment)
}

function extractMarketplaceSubpath(pathParts: string[]): { valid: boolean; subpath?: string } {
  if (pathParts.some((part) => !part || part === '.' || part === '..' || part.includes('\0') || part.includes('\\'))) {
    return { valid: false }
  }
  let dirParts = pathParts
  const last = dirParts.at(-1)?.toLowerCase()
  const prev = dirParts.at(-2)?.toLowerCase()
  if (prev === '.claude-plugin' && last === 'marketplace.json') {
    dirParts = dirParts.slice(0, -2)
  } else if (last === 'marketplace.json') {
    dirParts = dirParts.slice(0, -1)
  }
  if (dirParts.length === 0) return { valid: true }
  const normalized = normalizeRelativeSubpath('', dirParts.join('/'))
  if (!normalized) return { valid: false }
  return normalized === '.' ? { valid: true } : { valid: true, subpath: normalized }
}

function formatGithubTreeUrl(repoUrl: string, ref: string, relPath?: string): string {
  const encodedRef = encodeURIComponent(ref)
  return relPath && relPath !== '.'
    ? `${repoUrl}/tree/${encodedRef}/${encodeGithubPath(relPath)}`
    : `${repoUrl}/tree/${encodedRef}`
}

export function isClaudeMarketplaceJson(value: unknown): boolean {
  const obj = asRecord(value)
  if (!obj) return false
  if (typeof obj.version === 'string' && obj.version.startsWith('https://jsonfeed.org/')) return false
  return Boolean(asText(obj.name)) && Array.isArray(obj.plugins)
}

export function deriveGithubBaseRepoFromUrl(rawUrl: string): ClaudeMarketplaceBaseRepo | undefined {
  let url: URL
  let parts: string[]
  try {
    url = new URL(rawUrl)
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return undefined
  }
  const host = url.hostname.toLowerCase()
  const [owner, repo, marker, ...rest] = parts
  if (!isValidGithubSegment(owner ?? '') || !isValidGithubSegment(repo ?? '')) return undefined

  if (host === 'raw.githubusercontent.com') {
    if (marker === 'refs' && (rest[0] === 'heads' || rest[0] === 'tags') && rest[1] && isValidGitRef(rest[1])) {
      const sub = extractMarketplaceSubpath(rest.slice(2))
      if (!sub.valid) return undefined
      return { owner, repo, ref: rest[1], namespace: rest[0], ...(sub.subpath ? { subpath: sub.subpath } : {}) }
    }
    if (marker && isValidGitRef(marker)) {
      const sub = extractMarketplaceSubpath(rest)
      if (!sub.valid) return undefined
      return { owner, repo, ref: marker, ...(sub.subpath ? { subpath: sub.subpath } : {}) }
    }
    return undefined
  }

  if ((host === 'github.com' || host === 'www.github.com') && (marker === 'blob' || marker === 'tree') && rest[0]) {
    if (!isValidGitRef(rest[0])) return undefined
    const sub = extractMarketplaceSubpath(rest.slice(1))
    if (!sub.valid) return undefined
    return { owner, repo, ref: rest[0], ...(sub.subpath ? { subpath: sub.subpath } : {}) }
  }

  return undefined
}

function normalizeRelativeSubpath(pluginRoot: string, rawSource: string): string | null {
  // Validate the entry path independently first so ../ cannot climb out of baseRepo.subpath or pluginRoot.
  if (!rawSource || rawSource.startsWith('/') || rawSource.includes('\0') || rawSource.includes('\\')) return null
  const own = path.posix.normalize(rawSource).replace(/\/+$/, '')
  if (!own || own === '..' || own.startsWith('../')) return null
  const combinedParts = [pluginRoot, own === '.' ? '' : own].filter(Boolean)
  if (combinedParts.length === 0) return '.'
  const joined = combinedParts.join('/')
  if (joined.startsWith('/') || joined.includes('\0') || joined.includes('\\')) return null
  const normalized = path.posix.normalize(joined).replace(/\/+$/, '')
  if (!normalized || normalized === '..' || normalized.startsWith('../')) return null
  return normalized
}

function resolveMarketplaceEntryTarget(
  entrySource: unknown,
  pluginRoot: string,
  baseRepo?: ClaudeMarketplaceBaseRepo
): { kind: 'github' | 'zip'; url: string; githubRepoUrl: string | null } | null {
  if (typeof entrySource === 'string') {
    const trimmed = entrySource.trim()
    if (!trimmed) return null
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return resolveExternalUrlTarget(trimmed)
    }
    if (!baseRepo || !isValidGitRef(baseRepo.ref)) return null
    // metadata.pluginRoot applies only to bare plugin names, never to explicit relative paths (./ or .).
    const isExplicitRelative =
      trimmed === '.' || trimmed === '..' || trimmed.startsWith('./') || trimmed.startsWith('../')
    const basePrefix = [baseRepo.subpath, isExplicitRelative ? '' : pluginRoot].filter(Boolean).join('/')
    const relPath = normalizeRelativeSubpath(basePrefix, trimmed)
    if (!relPath) return null
    const repoUrl = `https://github.com/${baseRepo.owner}/${baseRepo.repo}`
    return {
      kind: 'github',
      url: formatGithubTreeUrl(repoUrl, baseRepo.ref, relPath),
      githubRepoUrl: repoUrl
    }
  }

  const sourceObj = asRecord(entrySource)
  if (!sourceObj) return null
  const kind = asText(sourceObj.source).toLowerCase()
  const rawSha = asText(sourceObj.sha)
  const rawRef = asText(sourceObj.ref)
  if (rawSha && !FULL_COMMIT_SHA_RE.test(rawSha)) return null
  if (rawRef && !isValidGitRef(rawRef)) return null
  const normalizedSha = rawSha ? rawSha.toLowerCase() : ''
  const pinnedRef = normalizedSha || rawRef

  if (kind === 'github') {
    const repoStr = asText(sourceObj.repo)
    const [owner, repo, ...extra] = repoStr.split('/')
    if (extra.length > 0 || !isValidGithubSegment(owner ?? '') || !isValidGithubSegment(repo ?? '')) return null
    const cleanRepo = repo.replace(/\.git$/i, '')
    if (!isValidGithubSegment(cleanRepo)) return null
    const repoUrl = `https://github.com/${owner}/${cleanRepo}`
    const rawPath = asText(sourceObj.path)
    if (rawPath) {
      const normalizedPath = normalizeRelativeSubpath('', rawPath)
      if (!normalizedPath) return null
      if (normalizedPath === '.' && !pinnedRef) return { kind: 'github', url: repoUrl, githubRepoUrl: repoUrl }
      const effectiveRef = pinnedRef || 'HEAD'
      return {
        kind: 'github',
        url: formatGithubTreeUrl(repoUrl, effectiveRef, normalizedPath),
        githubRepoUrl: repoUrl
      }
    }
    const url = pinnedRef ? formatGithubTreeUrl(repoUrl, pinnedRef) : repoUrl
    return { kind: 'github', url, githubRepoUrl: repoUrl }
  }

  if (kind === 'url') {
    const target = asText(sourceObj.url)
    return target ? resolveExternalUrlTarget(target, pinnedRef || undefined, normalizedSha || undefined) : null
  }

  return null
}

function resolveExternalUrlTarget(
  rawUrl: string,
  pinnedRef?: string,
  pinnedSha?: string
): { kind: 'github' | 'zip'; url: string; githubRepoUrl: string | null } | null {
  const normalized = normalizeSubscriptionUrl(rawUrl)
  if (!normalized) return null
  try {
    const parsed = new URL(normalized)
    if (/\.zip$/i.test(parsed.pathname)) {
      if (pinnedRef) return null
      return { kind: 'zip', url: normalized, githubRepoUrl: null }
    }
    const parts = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    if (parsed.hostname === 'github.com' && parts.length >= 2) {
      if (!isValidGithubSegment(parts[0]) || !isValidGithubSegment(parts[1])) return null
      const cleanRepo = parts[1].replace(/\.git$/i, '')
      if (!isValidGithubSegment(cleanRepo)) return null
      const repoUrl = `https://github.com/${parts[0]}/${cleanRepo}`

      if (!pinnedRef) {
        return { kind: 'github', url: normalized, githubRepoUrl: repoUrl }
      }
      if (parts.length === 2) {
        return { kind: 'github', url: formatGithubTreeUrl(repoUrl, pinnedRef), githubRepoUrl: repoUrl }
      }
      if (parts[2] === 'tree' && parts.length >= 4 && isValidGitRef(parts[3])) {
        if (pinnedSha && FULL_COMMIT_SHA_RE.test(parts[3]) && parts[3].toLowerCase() !== pinnedSha) {
          return null
        }
        const subpath = parts.length > 4 ? normalizeRelativeSubpath('', parts.slice(4).join('/')) : '.'
        if (!subpath) return null
        return { kind: 'github', url: formatGithubTreeUrl(repoUrl, pinnedRef, subpath), githubRepoUrl: repoUrl }
      }
      return null
    }
  } catch {
    return null
  }
  return null
}

function extractAuthor(entryAuthor: unknown, topOwner: unknown, fallbackOwner?: string): string {
  const entryAuthorObj = asRecord(entryAuthor)
  if (entryAuthorObj) return asText(entryAuthorObj.name) || asText(entryAuthorObj.email)
  const entryAuthorStr = asText(entryAuthor)
  if (entryAuthorStr) return entryAuthorStr
  const topOwnerObj = asRecord(topOwner)
  if (topOwnerObj) return asText(topOwnerObj.name) || asText(topOwnerObj.email)
  return asText(topOwner) || fallbackOwner || ''
}

function collectTags(entry: Record<string, unknown>): string[] {
  const tags = new Set<string>()
  for (const field of [entry.tags, entry.keywords]) {
    if (Array.isArray(field)) {
      for (const value of field) {
        const text = asText(value)
        if (text) tags.add(text)
      }
    }
  }
  const category = asText(entry.category)
  if (category) tags.add(category)
  return [...tags]
}

export function parseClaudeMarketplaceJson(
  data: unknown,
  context: {
    sourceId: string
    baseUrl: string
    baseRepo?: ClaudeMarketplaceBaseRepo
  }
): { name: string; items: MarketplaceSkillDetail[]; skipped: number } {
  const doc = asRecord(data)
  if (!doc || !isClaudeMarketplaceJson(doc)) {
    throw new Error('Expected a valid Claude Code marketplace manifest')
  }

  const name = asText(doc.name)
  const metadata = asRecord(doc.metadata)
  const rawPluginRoot = metadata ? asText(metadata.pluginRoot) : ''
  let pluginRoot = ''
  if (rawPluginRoot) {
    const normalizedRoot = normalizeRelativeSubpath('', rawPluginRoot)
    if (!normalizedRoot) {
      throw new Error('Invalid pluginRoot in Claude Code marketplace manifest')
    }
    pluginRoot = normalizedRoot === '.' ? '' : normalizedRoot
  }

  const effectiveBaseRepo = context.baseRepo ?? deriveGithubBaseRepoFromUrl(context.baseUrl)
  const plugins = Array.isArray(doc.plugins) ? doc.plugins : []
  const items = new Map<string, MarketplaceSkillDetail>()
  let skipped = 0

  for (const rawEntry of plugins) {
    const entry = asRecord(rawEntry)
    const entryName = entry ? asText(entry.name) : ''
    if (!entry || !entryName) {
      skipped++
      continue
    }

    const target = resolveMarketplaceEntryTarget(entry.source, pluginRoot, effectiveBaseRepo)
    if (!target) {
      skipped++
      continue
    }

    const identity = createHash('sha256').update(skillInstallIdentity(target.url)).digest('hex')
    const id = `${context.sourceId}:${identity}`
    const description = asText(entry.description)
    const author = extractAuthor(entry.author, doc.owner, effectiveBaseRepo?.owner)
    const version = asText(entry.version)

    items.set(id, {
      id,
      subscription: { sourceId: context.sourceId, kind: target.kind, url: target.url },
      name: { en: entryName, zh: null },
      description: { en: description, zh: null },
      longDescription: { en: description, zh: null },
      domain: asText(entry.category) || 'Other',
      author,
      version,
      tags: collectTags(entry),
      githubRepoUrl: target.githubRepoUrl,
      sourceUrl: target.url,
      icon: null,
      packageName: null,
      packageSize: null,
      hasPackage: true,
      downloadUrl: target.kind === 'zip' ? target.url : null,
      downloads: null,
      releaseDate: '',
      membersKnown: target.kind === 'github',
      isCollection: true,
      members: target.kind === 'github' ? [{ path: '', name: entryName }] : []
    })
  }

  return { name, items: [...items.values()], skipped }
}
