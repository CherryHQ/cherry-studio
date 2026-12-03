import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'

const DEFAULT_SLUG_MAX_LENGTH = 40
export const DEFAULT_WORKTREE_BRANCH_PREFIX = 'cherry/'

/**
 * Normalize a configurable worktree branch prefix into sanitized slash-separated
 * segments ending with `/`, falling back to `cherry/` when invalid or empty.
 */
export function normalizeWorktreeBranchPrefix(raw?: string): string {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return DEFAULT_WORKTREE_BRANCH_PREFIX

  const segments = trimmed
    .split('/')
    .map((segment) => sanitizePathSlug(segment, '', 24))
    .filter(Boolean)

  if (segments.length === 0) return DEFAULT_WORKTREE_BRANCH_PREFIX
  return `${segments.join('/')}/`
}

/**
 * Normalize an arbitrary branch or repository label into a safe single path segment.
 */
export function sanitizePathSlug(raw: string, fallback: string, maxLength = DEFAULT_SLUG_MAX_LENGTH): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')

  const truncated = cleaned.slice(0, maxLength).replace(/[.-]+$/g, '')
  return truncated || fallback
}

/**
 * Derive a stable repository bucket directory name from the repo root name and
 * a hash of its common `.git` directory so distinct clones never collide.
 */
export function buildRepoBucketName(repoRoot: string, repoCommonDir: string): string {
  const repoSlug = sanitizePathSlug(path.basename(repoRoot), 'repo', 32)
  const hash8 = createHash('sha256').update(path.resolve(repoCommonDir)).digest('hex').slice(0, 8)
  return `${repoSlug}-${hash8}`
}

/**
 * Compute the managed checkout directory path under `feature.agents.worktrees`.
 * Always appends `<shortId>` so recreating a branch after cleanup cannot collide
 * with an existing `agent_workspace.path` row still referenced by history sessions.
 */
export function buildWorktreeDirectoryPath(
  worktreesRoot: string,
  repoRoot: string,
  repoCommonDir: string,
  branch: string,
  shortId: string
): string {
  const bucket = buildRepoBucketName(repoRoot, repoCommonDir)
  const branchSlug = sanitizePathSlug(branch, 'branch', DEFAULT_SLUG_MAX_LENGTH)
  const suffix = sanitizePathSlug(shortId, 'wt', 12)
  return path.join(worktreesRoot, bucket, `${branchSlug}-${suffix}`)
}

/**
 * Generate a beginner-friendly `<prefix><slug>` branch name when the user omits one.
 */
export function generateDefaultBranchName(seed?: string, randomSuffix?: string, branchPrefix?: string): string {
  const prefix = normalizeWorktreeBranchPrefix(branchPrefix)
  const suffix = randomSuffix ? sanitizePathSlug(randomSuffix, 'copy', 8) : randomBytes(3).toString('hex')
  if (seed?.trim()) {
    const slug = sanitizePathSlug(seed, '', 28)
    if (slug) return `${prefix}${slug}`
  }
  return `${prefix}worktree-${suffix}`
}

function normalizeForContainment(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Return true iff `candidatePath` resolves strictly inside `rootDir` (never equal to `rootDir`).
 */
export function isPathStrictlyInside(rootDir: string, candidatePath: string): boolean {
  const normalizedRoot = normalizeForContainment(rootDir)
  const normalizedCandidate = normalizeForContainment(candidatePath)
  const relative = path.relative(normalizedRoot, normalizedCandidate)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}
