import type { DiffScopeKind } from '@cherrystudio/protocol/ui/diff'
import type {
  DiffReviewedFileEntry,
  DiffScopePreference,
  DiffSessionReviewRecord,
  DiffSessionReviewStateMap
} from '@shared/data/cache/cacheValueTypes'

export const DIFF_REVIEW_MAX_SESSIONS = 64
export const DIFF_REVIEW_MAX_SCOPES_PER_SESSION = 16
export const DIFF_REVIEW_MAX_FILES_PER_SCOPE = 500
export const DIFF_TREE_MIN_WIDTH_PX = 180
export const DIFF_TREE_MAX_WIDTH_PX = 480
export const DIFF_TREE_DEFAULT_WIDTH_PX = 256

const VALID_SCOPE_KINDS = new Set<DiffScopeKind>([
  'turn',
  'tool-call',
  'workspace',
  'comparison',
  'snapshot',
  'external'
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidScopeKind(value: unknown): value is DiffScopeKind {
  return typeof value === 'string' && VALID_SCOPE_KINDS.has(value as DiffScopeKind)
}

export function clampDiffTreeWidth(width: unknown): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) return DIFF_TREE_DEFAULT_WIDTH_PX
  return Math.min(DIFF_TREE_MAX_WIDTH_PX, Math.max(DIFF_TREE_MIN_WIDTH_PX, Math.round(width)))
}

export function sanitizeScopePreference(value: unknown): DiffScopePreference | null {
  if (!isPlainRecord(value)) return null
  if (typeof value.sourceId !== 'string' || !value.sourceId) return null
  if (!isValidScopeKind(value.scopeKind)) return null
  return { sourceId: value.sourceId, scopeKind: value.scopeKind }
}

function sanitizeReviewedFiles(raw: unknown): Record<string, DiffReviewedFileEntry> {
  if (!isPlainRecord(raw)) return {}
  const entries: Array<[string, DiffReviewedFileEntry]> = []
  for (const [filePath, candidate] of Object.entries(raw)) {
    if (!filePath || !isPlainRecord(candidate)) continue
    if (typeof candidate.contentDigest !== 'string' || !candidate.contentDigest) continue
    const reviewedAt =
      typeof candidate.reviewedAt === 'number' && Number.isFinite(candidate.reviewedAt) ? candidate.reviewedAt : 0
    entries.push([filePath, { contentDigest: candidate.contentDigest, reviewedAt }])
  }
  entries.sort((a, b) => b[1].reviewedAt - a[1].reviewedAt)
  return Object.fromEntries(entries.slice(0, DIFF_REVIEW_MAX_FILES_PER_SCOPE))
}

function sanitizeReviewedByScope(raw: unknown): Record<string, Record<string, DiffReviewedFileEntry>> | undefined {
  if (!isPlainRecord(raw)) return undefined
  const scopes: Array<{ key: string; latestAt: number; files: Record<string, DiffReviewedFileEntry> }> = []
  for (const [scopeKey, rawFiles] of Object.entries(raw)) {
    if (!scopeKey) continue
    const files = sanitizeReviewedFiles(rawFiles)
    const values = Object.values(files)
    if (values.length === 0) continue
    let latestAt = 0
    for (const entry of values) {
      if (entry.reviewedAt > latestAt) latestAt = entry.reviewedAt
    }
    scopes.push({ key: scopeKey, latestAt, files })
  }
  if (scopes.length === 0) return undefined
  scopes.sort((a, b) => b.latestAt - a.latestAt)
  return Object.fromEntries(scopes.slice(0, DIFF_REVIEW_MAX_SCOPES_PER_SESSION).map((s) => [s.key, s.files]))
}

export function sanitizeSessionReviewRecord(raw: unknown): DiffSessionReviewRecord | null {
  if (!isPlainRecord(raw)) return null
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  let selectedScope: DiffSessionReviewRecord['selectedScope']
  if (isPlainRecord(raw.selectedScope)) {
    const { sourceId, scopeId, scopeKind } = raw.selectedScope
    if (
      typeof sourceId === 'string' &&
      sourceId &&
      typeof scopeId === 'string' &&
      scopeId &&
      isValidScopeKind(scopeKind)
    ) {
      selectedScope = { sourceId, scopeId, scopeKind }
    }
  }
  const searchQuery = typeof raw.searchQuery === 'string' && raw.searchQuery ? raw.searchQuery : undefined
  const reviewedByScope = sanitizeReviewedByScope(raw.reviewedByScope)
  if (!selectedScope && !searchQuery && !reviewedByScope) return null
  return {
    updatedAt,
    ...(selectedScope ? { selectedScope } : undefined),
    ...(searchQuery ? { searchQuery } : undefined),
    ...(reviewedByScope ? { reviewedByScope } : undefined)
  }
}

export function pruneSessionReviewStateMap(raw: unknown): DiffSessionReviewStateMap {
  if (!isPlainRecord(raw)) return {}
  const entries: Array<[string, DiffSessionReviewRecord]> = []
  for (const [sessionKey, candidate] of Object.entries(raw)) {
    if (!sessionKey) continue
    const sanitized = sanitizeSessionReviewRecord(candidate)
    if (sanitized) entries.push([sessionKey, sanitized])
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  return Object.fromEntries(entries.slice(0, DIFF_REVIEW_MAX_SESSIONS))
}

export function getSessionReviewRecord(rawMap: unknown, sessionKey: string): DiffSessionReviewRecord | null {
  if (!sessionKey || !isPlainRecord(rawMap)) return null
  return sanitizeSessionReviewRecord(rawMap[sessionKey])
}

export function updateSessionReviewRecord(
  rawMap: unknown,
  sessionKey: string,
  updater: (current: DiffSessionReviewRecord | null) => DiffSessionReviewRecord | null,
  now = Date.now()
): DiffSessionReviewStateMap {
  const map = pruneSessionReviewStateMap(rawMap)
  if (!sessionKey) return map
  const current = map[sessionKey] ?? null
  const next = updater(current)
  const sanitizedNext = next ? sanitizeSessionReviewRecord({ ...next, updatedAt: now }) : null
  const merged: DiffSessionReviewStateMap = { ...map }
  if (sanitizedNext) {
    merged[sessionKey] = sanitizedNext
  } else {
    delete merged[sessionKey]
  }
  return pruneSessionReviewStateMap(merged)
}

export function isFileReviewed(
  reviewedForScope: Readonly<Record<string, DiffReviewedFileEntry>> | undefined,
  filePath: string,
  contentDigest: string | undefined
): boolean {
  if (!reviewedForScope || !contentDigest) return false
  const entry = reviewedForScope[filePath]
  return Boolean(entry && entry.contentDigest === contentDigest)
}

export function toggleFileReviewedInRecord(
  current: DiffSessionReviewRecord | null,
  scopeKey: string,
  filePath: string,
  contentDigest: string,
  reviewed: boolean,
  now = Date.now()
): DiffSessionReviewRecord | null {
  const nextByScope: Record<string, Record<string, DiffReviewedFileEntry>> = {
    ...current?.reviewedByScope
  }
  const currentScopeFiles = { ...nextByScope[scopeKey] }
  if (reviewed) {
    currentScopeFiles[filePath] = { contentDigest, reviewedAt: now }
    nextByScope[scopeKey] = currentScopeFiles
  } else {
    delete currentScopeFiles[filePath]
    if (Object.keys(currentScopeFiles).length > 0) {
      nextByScope[scopeKey] = currentScopeFiles
    } else {
      delete nextByScope[scopeKey]
    }
  }
  return sanitizeSessionReviewRecord({
    ...current,
    updatedAt: now,
    reviewedByScope: Object.keys(nextByScope).length > 0 ? nextByScope : undefined
  })
}

export function makeDiffSessionStorageKey(scope: { sessionId?: string | null; workspacePath?: string | null }): string {
  const sessionId = scope.sessionId?.trim()
  if (sessionId) return `session:${sessionId}`
  const workspacePath = scope.workspacePath?.trim()
  if (workspacePath) return `workspace:${workspacePath}`
  return ''
}
