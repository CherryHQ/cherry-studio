import { describe, expect, it } from 'vitest'

import {
  clampDiffTreeWidth,
  DIFF_REVIEW_MAX_FILES_PER_SCOPE,
  DIFF_REVIEW_MAX_SCOPES_PER_SESSION,
  DIFF_REVIEW_MAX_SESSIONS,
  DIFF_TREE_DEFAULT_WIDTH_PX,
  DIFF_TREE_MAX_WIDTH_PX,
  DIFF_TREE_MIN_WIDTH_PX,
  getSessionReviewRecord,
  isFileReviewed,
  pruneSessionReviewStateMap,
  sanitizeScopePreference,
  toggleFileReviewedInRecord,
  updateSessionReviewRecord
} from '../diffReviewStorage'

describe('diffReviewStorage', () => {
  it('clamps tree width and recovers safely from invalid values', () => {
    expect(clampDiffTreeWidth(undefined)).toBe(DIFF_TREE_DEFAULT_WIDTH_PX)
    expect(clampDiffTreeWidth(Number.NaN)).toBe(DIFF_TREE_DEFAULT_WIDTH_PX)
    expect(clampDiffTreeWidth(50)).toBe(DIFF_TREE_MIN_WIDTH_PX)
    expect(clampDiffTreeWidth(999)).toBe(DIFF_TREE_MAX_WIDTH_PX)
    expect(clampDiffTreeWidth(312.4)).toBe(312)
  })

  it('validates scope preference and drops malformed records', () => {
    expect(sanitizeScopePreference(null)).toBeNull()
    expect(sanitizeScopePreference({ sourceId: 'vcs', scopeKind: 'invalid' })).toBeNull()
    expect(sanitizeScopePreference({ sourceId: 'vcs', scopeKind: 'comparison' })).toEqual({
      sourceId: 'vcs',
      scopeKind: 'comparison'
    })
  })

  it('invalidates reviewed state whenever contentDigest changes', () => {
    const rec = toggleFileReviewedInRecord(null, 'vcs\0working', 'src/a.ts', 'digest-v1', true, 100)
    expect(isFileReviewed(rec?.reviewedByScope?.['vcs\0working'], 'src/a.ts', 'digest-v1')).toBe(true)
    expect(isFileReviewed(rec?.reviewedByScope?.['vcs\0working'], 'src/a.ts', 'digest-v2')).toBe(false)
    expect(isFileReviewed(rec?.reviewedByScope?.['vcs\0working'], 'src/a.ts', undefined)).toBe(false)

    const cleared = toggleFileReviewedInRecord(rec, 'vcs\0working', 'src/a.ts', 'digest-v1', false, 200)
    expect(cleared).toBeNull()
  })

  it('enforces deterministic LRU bounds on sessions, scopes, and files and recovers from corruption', () => {
    expect(pruneSessionReviewStateMap('corrupt')).toEqual({})
    expect(getSessionReviewRecord({ s1: { bad: true } }, 's1')).toBeNull()

    let map = {}
    for (let i = 0; i < DIFF_REVIEW_MAX_SESSIONS + 10; i++) {
      map = updateSessionReviewRecord(map, `session:${i}`, () => ({ updatedAt: i, searchQuery: `q${i}` }), i + 1)
    }
    const keys = Object.keys(map)
    expect(keys).toHaveLength(DIFF_REVIEW_MAX_SESSIONS)
    expect(keys).not.toContain('session:0')
    expect(keys).toContain(`session:${DIFF_REVIEW_MAX_SESSIONS + 9}`)

    const oversizedScopes: Record<string, Record<string, { contentDigest: string; reviewedAt: number }>> = {}
    for (let s = 0; s < DIFF_REVIEW_MAX_SCOPES_PER_SESSION + 5; s++) {
      oversizedScopes[`scope:${s}`] = { 'a.ts': { contentDigest: `d${s}`, reviewedAt: s + 1 } }
    }
    const prunedScopes = pruneSessionReviewStateMap({
      'session:big': { updatedAt: 999, reviewedByScope: oversizedScopes }
    })
    expect(Object.keys(prunedScopes['session:big'].reviewedByScope ?? {})).toHaveLength(
      DIFF_REVIEW_MAX_SCOPES_PER_SESSION
    )

    const oversizedFiles: Record<string, { contentDigest: string; reviewedAt: number }> = {}
    for (let f = 0; f < DIFF_REVIEW_MAX_FILES_PER_SCOPE + 20; f++) {
      oversizedFiles[`src/file-${f}.ts`] = { contentDigest: `d${f}`, reviewedAt: f + 1 }
    }
    const prunedFiles = pruneSessionReviewStateMap({
      'session:files': { updatedAt: 999, reviewedByScope: { 'vcs\0working': oversizedFiles } }
    })
    expect(Object.keys(prunedFiles['session:files'].reviewedByScope?.['vcs\0working'] ?? {})).toHaveLength(
      DIFF_REVIEW_MAX_FILES_PER_SCOPE
    )
  })
})
