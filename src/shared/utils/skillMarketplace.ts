import {
  ClaudePluginsSearchResponseSchema,
  ClawhubSearchResponseSchema,
  type RepositorySkillRegistry,
  type SkillSearchResult,
  type SkillSearchSource,
  SkillsShSearchResponseSchema
} from '@shared/types/skill'

import { repairUtf8FromLatin1 } from './text'

export const SKILL_SEARCH_FAILED_ERROR = 'skill_search_failed'
export const SKILL_DIRECTORY_CONTENT_HASH_PREFIX = 'directory-sha256:'

type MarketplaceSource = {
  name: SkillSearchSource
  buildUrl: (query: string) => string
  normalize: (raw: unknown) => SkillSearchResult[]
}

/**
 * Shared normalizer for the claude-plugins.dev marketplace response. Used by both the renderer
 * search UI (`skillSearch.ts`) and the main-process `skills` MCP server so they build install
 * identifiers by the SAME rule — from the real `directoryPath`, never the display name.
 *
 * An entry whose install source can't be resolved reliably (missing repo owner/name, or no
 * `directoryPath`) is dropped: cloning + scanning a repo without an exact directory can install a
 * different skill than the one the user picked, so we fail closed rather than guess.
 */

function normalizeDirectoryPath(directoryPath: string | null | undefined): string | null {
  const normalized = directoryPath
    ?.split('/')
    .map((part) => part.trim())
    .filter(Boolean)
    .join('/')

  return normalized || null
}

function getDirectoryPathFromGithubTreeUrl(
  sourceUrl: string | null | undefined,
  repoOwner: string,
  repoName: string
): string | null {
  if (!sourceUrl) return null

  try {
    const url = new URL(sourceUrl)
    const [owner, repo, type, branch, ...pathParts] = url.pathname
      .split('/')
      .filter(Boolean)
      .map((part) => decodeURIComponent(part))

    if (
      url.hostname !== 'github.com' ||
      owner?.toLowerCase() !== repoOwner.toLowerCase() ||
      repo?.toLowerCase() !== repoName.toLowerCase() ||
      type !== 'tree' ||
      !branch ||
      !['main', 'master'].includes(branch)
    ) {
      return null
    }

    return normalizeDirectoryPath(pathParts.join('/'))
  } catch {
    return null
  }
}

function skillDisplayText({ name, description }: { name: string; description?: string | null }) {
  return {
    name: repairUtf8FromLatin1(name),
    description: description == null ? null : repairUtf8FromLatin1(description)
  }
}

export function normalizeClaudePlugins(raw: unknown): SkillSearchResult[] {
  const parsed = ClaudePluginsSearchResponseSchema.safeParse(raw)
  if (!parsed.success) throw new Error('Invalid claude-plugins.dev search response')

  return parsed.data.skills.flatMap((s) => {
    const repoOwner = s.metadata?.repoOwner ?? ''
    const repoName = s.metadata?.repoName ?? ''
    const directoryPath =
      normalizeDirectoryPath(s.metadata?.directoryPath) ??
      getDirectoryPathFromGithubTreeUrl(s.sourceUrl, repoOwner, repoName)
    // Skip entries without a resolvable install source (repo owner/name are required to clone,
    // directoryPath is required to avoid ambiguous repo scans that may install a different skill).
    if (!repoOwner || !repoName || !directoryPath) return []
    return {
      slug: s.id,
      ...skillDisplayText(s),
      author: s.author ?? s.namespace ?? null,
      stars: s.stars ?? 0,
      downloads: s.installs ?? 0,
      sourceRegistry: 'claude-plugins.dev' as SkillSearchSource,
      sourceUrl:
        s.sourceUrl ?? `https://github.com/${repoOwner}/${repoName}/tree/main/${encodeGithubPath(directoryPath)}`,
      // The install identifier is owner/repo/directoryPath — the REAL directory, not the display name.
      installSource: repositorySkillSource('claude-plugins.dev', repoOwner + '/' + repoName, directoryPath)
    }
  })
}

export type GithubSkillLocation = {
  owner: string
  repo: string
  refNamespace: 'heads' | 'tags' | null
  /** Decoded ref and path segments. Their boundary is resolved from the repository's actual refs. */
  refAndPath: string[]
  descriptorFileName: 'SKILL.md' | 'skill.md'
}

const GITHUB_REPO_PART = /^[a-zA-Z0-9_.-]+$/

export function isGithubRepositoryPart(part: string): boolean {
  return GITHUB_REPO_PART.test(part) && part !== '.' && part !== '..'
}

export function isSkillDirectoryPath(directory: string): boolean {
  return !directory.split('/').some(invalidPathPart)
}

export function repositorySkillSource(registry: RepositorySkillRegistry, repository: string, member: string) {
  const prefix = registry === 'skills.sh' ? 'skills.sh' : 'claude-plugins'
  return prefix + ':' + repository + '/' + member
}

/** Repository identity is case-insensitive. Names and directory paths must retain their original case. */
export function parseRepositorySkillSource(installSource: string) {
  const colon = installSource.indexOf(':')
  if (colon < 0) return null
  const prefix = installSource.slice(0, colon)
  const registry: RepositorySkillRegistry | null =
    prefix === 'skills.sh' ? 'skills.sh' : prefix === 'claude-plugins' ? 'claude-plugins.dev' : null
  if (!registry) return null
  const [owner, repo, ...parts] = installSource.slice(colon + 1).split('/')
  if (!owner || !repo || ![owner, repo].every(isGithubRepositoryPart)) return null
  const member = parts.join('/')
  if (registry === 'skills.sh' ? !isGithubRepositoryPart(member) : !isSkillDirectoryPath(member)) return null
  const repository = owner + '/' + repo
  return { registry, repository, member, key: repositorySkillSource(registry, repository.toLowerCase(), member) }
}

function invalidPathPart(part: string): boolean {
  // A decoded `/` would silently change the depth the installer resolves, `\` does the same on
  // Windows, and a NUL cannot reach the filesystem; none can name a real GitHub entry.
  return (
    !part ||
    part !== part.trim() ||
    part === '.' ||
    part === '..' ||
    part.includes('\\') ||
    part.includes('/') ||
    part.includes('\0')
  )
}

/**
 * Re-encode a decoded repo path for use in a URL. `GithubSkillLocation.refAndPath` is decoded so
 * the installer can resolve it on disk; concatenating it raw would break the round-trip back through
 * `parseGithubSkillUrl` (a `#` in a directory name turns the rest of the URL into a fragment).
 */
export function encodeGithubPath(directoryPath: string): string {
  return directoryPath.split('/').map(encodeURIComponent).join('/')
}

/** Rejects git ref strings with control chars, traversal sequences, or invalid path components. */
export function isValidGitRef(ref: string): boolean {
  if (!ref || ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.')) return false
  if (/[~^:?*[\\]/.test(ref) || ref.includes('..') || ref.includes('@{') || ref === '@') return false
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return false
  }
  return ref
    .split('/')
    .every((segment) => Boolean(segment) && segment !== '.' && !segment.startsWith('.') && !segment.endsWith('.lock'))
}

/**
 * Parse a GitHub URL pointing at one skill's SKILL.md file, e.g.
 * `https://github.com/{owner}/{repo}/blob/{ref}/{dir}/SKILL.md` (or the `raw.githubusercontent.com`
 * form). The renderer validates input and `SkillService` resolves the install with this same parser,
 * so a URL the UI accepts is exactly one the installer can clone.
 *
 * The SKILL.md file name is required: the enclosing directory is what identifies the skill, and a
 * bare repo or tree URL would leave the installer guessing which of several skills was meant.
 */
export function parseGithubSkillUrl(rawUrl: string): GithubSkillLocation | null {
  let url: URL
  let segments: string[]
  try {
    const trimmedUrl = rawUrl.trim()
    url = new URL(trimmedUrl)
    const pathMatch = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+(\/[^?#]*)?(?:[?#]|$)/i.exec(trimmedUrl)
    if (!pathMatch) return null
    const rawPath = pathMatch[1] ?? ''
    const rawSegments = rawPath.split('/').filter(Boolean).map(decodeURIComponent)
    // WHATWG URL parsing removes literal dot segments before exposing `pathname`; inspect the raw
    // path first so accepting a repository-root descriptor does not turn traversal into a valid ref.
    if (rawSegments.some(invalidPathPart)) return null
    // Decoding belongs inside the guard: `new URL` accepts a lone `%`, but decoding one throws, and
    // callers rely on invalid input returning null rather than raising mid-render.
    segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '')
  const [owner, rawRepo, ...tail] = segments
  // `tree` denotes a directory. GitHub's Raw action uses `/raw/refs/heads/...` and redirects to the
  // raw-content host, so both file routes belong to the same syntax contract.
  const rawRefAndPath =
    host === 'github.com' && (tail[0] === 'blob' || tail[0] === 'raw')
      ? tail.slice(1)
      : host === 'raw.githubusercontent.com'
        ? tail
        : null
  if (!rawRefAndPath) return null

  const repo = rawRepo?.replace(/\.git$/i, '')
  const fileName = rawRefAndPath.at(-1)
  const descriptorFileName = fileName === 'SKILL.md' || fileName === 'skill.md' ? fileName : null
  let refAndPath = rawRefAndPath.slice(0, -1)
  let refNamespace: GithubSkillLocation['refNamespace'] = null

  if (refAndPath[0] === 'refs' && (refAndPath[1] === 'heads' || refAndPath[1] === 'tags')) {
    refNamespace = refAndPath[1]
    refAndPath = refAndPath.slice(2)
  }

  if (!owner || !repo || !descriptorFileName) return null
  if (![owner, repo].every((part) => GITHUB_REPO_PART.test(part))) return null
  // A single segment can be a ref selecting a descriptor at the repository root.
  if (refAndPath.length < 1 || refAndPath.some(invalidPathPart)) return null

  return { owner, repo, refNamespace, refAndPath, descriptorFileName }
}

export type GiteaSkillLocation = {
  /** Lowercased host without a leading `www.`, e.g. `gitea.example.com`. */
  host: string
  owner: string
  repo: string
  /** Decoded ref and path segments. Their boundary is resolved from the repository's actual refs. */
  refAndPath: string[]
  descriptorFileName: 'SKILL.md' | 'skill.md'
}

/**
 * Parse a Gitea URL pointing at one skill's SKILL.md file, in either copyable shape:
 * `https://{host}/{owner}/{repo}/src/branch/{ref}/{dir}/SKILL.md` or the `/raw/branch/` twin.
 * Any HTTPS host is accepted; the renderer validates input and `SkillService` resolves the
 * install with this same parser, so a URL the UI accepts is exactly one the installer can clone.
 *
 * Like GitHub, the boundary between the ref and the directory is resolved against the
 * repository's own refs at install time, so branch names containing `/` work. Tag and commit
 * routes, bare repository or tree URLs, non-HTTPS URLs and URLs with embedded credentials are
 * rejected, as is any URL not ending in the SKILL.md descriptor name.
 */
export function parseGiteaSkillUrl(rawUrl: string): GiteaSkillLocation | null {
  let url: URL
  let segments: string[]
  try {
    const trimmedUrl = rawUrl.trim()
    url = new URL(trimmedUrl)
    const pathMatch = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+(\/[^?#]*)?(?:[?#]|$)/i.exec(trimmedUrl)
    if (!pathMatch) return null
    const rawPath = pathMatch[1] ?? ''
    if (
      Array.from(trimmedUrl).some((character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127) ||
      rawPath.endsWith('/')
    )
      return null
    const rawSegments = rawPath.split('/').slice(1).map(decodeURIComponent)
    if (rawSegments.some(invalidPathPart)) return null
    segments = rawSegments
  } catch {
    return null
  }

  // Anonymous access only: credentials are never read, stored or sent.
  if (url.protocol !== 'https:' || url.username || url.password) return null

  const host = url.host.toLowerCase()
  const [owner, rawRepo, route, refKind, ...tail] = segments
  // Gitea exposes a skill descriptor under /src/branch/ (file view) and /raw/branch/ (download).
  const refAndPath = (route === 'src' || route === 'raw') && refKind === 'branch' ? tail : null
  if (!refAndPath) return null

  const repo = rawRepo?.replace(/\.git$/i, '')
  const fileName = refAndPath.at(-1)
  const descriptorFileName = fileName === 'SKILL.md' || fileName === 'skill.md' ? fileName : null
  const refAndDir = refAndPath.slice(0, -1)

  if (!host || !owner || !repo || !descriptorFileName) return null
  if (![owner, repo].every((part) => GITHUB_REPO_PART.test(part))) return null
  // A single segment can be a ref selecting a descriptor at the repository root.
  if (refAndDir.length < 1 || refAndDir.some(invalidPathPart)) return null

  return { host, owner, repo, refAndPath: refAndDir, descriptorFileName }
}

/** The canonical `src/branch` descriptor URL identifying a Gitea skill install. */
export function buildGiteaSkillUrl(location: GiteaSkillLocation): string {
  const path = encodeGithubPath(location.refAndPath.join('/'))
  return `https://${location.host}/${location.owner}/${location.repo}/src/branch/${path}/${location.descriptorFileName}`
}

/** Present a validated Gitea SKILL.md URL as an installable search result. */
export function buildGiteaSkillResult(rawUrl: string): SkillSearchResult | null {
  const location = parseGiteaSkillUrl(rawUrl)
  if (!location) return null

  const canonicalUrl = buildGiteaSkillUrl(location)
  return {
    slug: `${location.host}/${location.owner}/${location.repo}/${location.refAndPath.join('/')}`,
    name: location.repo,
    description: null,
    author: location.owner,
    stars: 0,
    downloads: 0,
    sourceRegistry: 'gitea',
    sourceUrl: canonicalUrl,
    installSource: `gitea:${canonicalUrl}`
  }
}

/** Present a validated GitHub SKILL.md URL as an installable search result. */
export function buildGithubSkillResult(rawUrl: string): SkillSearchResult | null {
  const location = parseGithubSkillUrl(rawUrl)
  if (!location) return null

  const { owner, repo, refNamespace, refAndPath, descriptorFileName } = location
  const path = encodeGithubPath(refAndPath.join('/'))
  const canonicalUrl = refNamespace
    ? `https://raw.githubusercontent.com/${owner}/${repo}/refs/${refNamespace}/${path}/${descriptorFileName}`
    : `https://github.com/${owner}/${repo}/blob/${path}/${descriptorFileName}`
  return {
    slug: `${owner}/${repo}/${refNamespace ? `refs/${refNamespace}/` : ''}${refAndPath.join('/')}`,
    name: repo,
    description: null,
    author: owner,
    stars: 0,
    downloads: 0,
    sourceRegistry: 'github',
    sourceUrl: canonicalUrl,
    installSource: `github:${canonicalUrl}`
  }
}

export type ParsedSkillSourceUrl = {
  sourceRegistry: SkillSearchSource
  installSource: string
}

/** Recover the exact marketplace install handle persisted as a Skill source URL. */
export function parseSkillSourceUrl(sourceUrl: string): ParsedSkillSourceUrl | null {
  const githubResult = buildGithubSkillResult(sourceUrl)
  if (githubResult) {
    return { sourceRegistry: githubResult.sourceRegistry, installSource: githubResult.installSource }
  }

  const giteaResult = buildGiteaSkillResult(sourceUrl)
  if (giteaResult) {
    return { sourceRegistry: giteaResult.sourceRegistry, installSource: giteaResult.installSource }
  }

  let url: URL
  let pathParts: string[]
  try {
    url = new URL(sourceUrl.trim())
    pathParts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null
  if (pathParts.some(invalidPathPart)) return null

  const host = url.hostname.toLowerCase().replace(/^www\./, '')
  if (host === 'skills.sh') {
    const [owner, repo, skillName, ...extraParts] = pathParts
    if (
      extraParts.length > 0 ||
      !owner ||
      !repo ||
      !skillName ||
      !GITHUB_REPO_PART.test(owner) ||
      !GITHUB_REPO_PART.test(repo)
    ) {
      return null
    }
    return {
      sourceRegistry: 'skills.sh',
      installSource: repositorySkillSource('skills.sh', owner + '/' + repo, skillName)
    }
  }

  if (host === 'clawhub.ai') {
    const [owner, skillsSegment, slug, ...extraParts] = pathParts
    if (
      extraParts.length > 0 ||
      skillsSegment !== 'skills' ||
      !owner ||
      !slug ||
      !GITHUB_REPO_PART.test(owner) ||
      !GITHUB_REPO_PART.test(slug)
    ) {
      return null
    }
    return { sourceRegistry: 'clawhub.ai', installSource: `clawhub:${owner}/${slug}` }
  }

  if (host === 'github.com') {
    const [owner, repo, treeSegment, branch, ...directoryParts] = pathParts
    if (
      treeSegment !== 'tree' ||
      !branch ||
      !['main', 'master'].includes(branch) ||
      !owner ||
      !repo ||
      !GITHUB_REPO_PART.test(owner) ||
      !GITHUB_REPO_PART.test(repo) ||
      directoryParts.length === 0
    ) {
      return null
    }
    return {
      sourceRegistry: 'claude-plugins.dev',
      installSource: repositorySkillSource('claude-plugins.dev', owner + '/' + repo, directoryParts.join('/'))
    }
  }

  return null
}

export function isSkillDirectoryContentHash(contentHash: string): boolean {
  return new RegExp(`^${SKILL_DIRECTORY_CONTENT_HASH_PREFIX}[a-f0-9]{64}$`).test(contentHash)
}

export function hasSkillRemoteUpdateProvenance(skill: {
  source: string
  sourceUrl: string | null
  contentHash: string
}): boolean {
  return (
    skill.source === 'marketplace' &&
    skill.sourceUrl !== null &&
    parseSkillSourceUrl(skill.sourceUrl) !== null &&
    isSkillDirectoryContentHash(skill.contentHash)
  )
}

export function normalizeSkillsSh(raw: unknown): SkillSearchResult[] {
  const parsed = SkillsShSearchResponseSchema.safeParse(raw)
  if (!parsed.success) throw new Error('Invalid skills.sh search response')

  return parsed.data.skills
    .filter((skill) => parseRepositorySkillSource(`skills.sh:${skill.id}`))
    .map((skill) => ({
      slug: skill.id,
      ...skillDisplayText(skill),
      author: skill.source.split('/')[0] ?? null,
      stars: 0,
      downloads: skill.installs,
      sourceRegistry: 'skills.sh',
      sourceUrl: `https://skills.sh/${skill.id}`,
      installSource: `skills.sh:${skill.id}`
    }))
}

export function normalizeClawhub(raw: unknown): SkillSearchResult[] {
  const parsed = ClawhubSearchResponseSchema.safeParse(raw)
  if (!parsed.success) throw new Error('Invalid clawhub.ai search response')

  return parsed.data.results.flatMap((skill) => {
    if (!skill.ownerHandle) return []

    return {
      slug: skill.slug,
      name: skill.displayName,
      description: skill.summary ?? null,
      author: skill.ownerHandle,
      stars: 0,
      downloads: 0,
      sourceRegistry: 'clawhub.ai' as const,
      sourceUrl: `https://clawhub.ai/${skill.ownerHandle}/skills/${skill.slug}`,
      installSource: `clawhub:${skill.ownerHandle}/${skill.slug}`
    }
  })
}

const MARKETPLACE_SOURCES: readonly MarketplaceSource[] = [
  {
    name: 'skills.sh',
    buildUrl: (query) => {
      const url = new URL('https://skills.sh/api/search')
      url.searchParams.set('q', query)
      return url.toString()
    },
    normalize: normalizeSkillsSh
  },
  {
    name: 'claude-plugins.dev',
    buildUrl: (query) => {
      const url = new URL('https://api.claude-plugins.dev/api/skills/search')
      url.searchParams.set('q', query)
      url.searchParams.set('limit', '20')
      return url.toString()
    },
    normalize: normalizeClaudePlugins
  },
  {
    name: 'clawhub.ai',
    buildUrl: (query) => {
      const url = new URL('https://clawhub.ai/api/v1/search')
      url.searchParams.set('q', query)
      return url.toString()
    },
    normalize: normalizeClawhub
  }
]

/**
 * Search every supported registry with caller-provided transport.
 * Partial failures are preserved; only an all-source failure rejects.
 */
export async function searchSkillMarketplaces(
  query: string,
  fetchJson: (url: string) => Promise<unknown>,
  onSourceFailure?: (source: SkillSearchSource, error: unknown) => void,
  selectedSource?: SkillSearchSource
): Promise<SkillSearchResult[]> {
  const trimmed = query.trim()
  if (!trimmed) return []

  const sources = MARKETPLACE_SOURCES.filter((source) => !selectedSource || source.name === selectedSource)
  const settled = await Promise.allSettled(
    sources.map(async (source) => source.normalize(await fetchJson(source.buildUrl(trimmed))))
  )
  const combined: SkillSearchResult[] = []
  let failedSourceCount = 0

  for (const [index, result] of settled.entries()) {
    if (result.status === 'fulfilled') {
      combined.push(...result.value)
    } else {
      failedSourceCount += 1
      onSourceFailure?.(sources[index].name, result.reason)
    }
  }

  if (failedSourceCount === sources.length) {
    throw new Error(SKILL_SEARCH_FAILED_ERROR)
  }

  const seen = new Set<string>()
  return combined.filter((result) => {
    const key = result.installSource
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
