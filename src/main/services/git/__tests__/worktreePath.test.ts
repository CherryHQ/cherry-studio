import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  buildRepoBucketName,
  buildWorktreeDirectoryPath,
  generateDefaultBranchName,
  isPathStrictlyInside,
  normalizeWorktreeBranchPrefix,
  sanitizePathSlug
} from '../worktreePath'

describe('worktreePath', () => {
  it('sanitizes branch names into safe single path slugs', () => {
    expect(sanitizePathSlug('feat/git-worktree_v1', 'branch')).toBe('feat-git-worktree_v1')
    expect(sanitizePathSlug('///../..', 'branch')).toBe('branch')
    expect(sanitizePathSlug('a'.repeat(80), 'branch', 20)).toHaveLength(20)
  })

  it('builds distinct worktree paths per shortId and distinct repo buckets per common dir', () => {
    const bucketA = buildRepoBucketName('/repos/app', '/repos/app/.git')
    const bucketB = buildRepoBucketName('/other/app', '/other/app/.git')
    expect(bucketA).not.toBe(bucketB)

    const p1 = buildWorktreeDirectoryPath('/wt', '/repos/app', '/repos/app/.git', 'feat/a', '1111aaaa')
    const p2 = buildWorktreeDirectoryPath('/wt', '/repos/app', '/repos/app/.git', 'feat/a', '2222bbbb')
    expect(p1).not.toBe(p2)
    expect(path.basename(p1)).toBe('feat-a-1111aaaa')
  })

  it('generates cherry/ default branch names and honors normalized custom prefixes', () => {
    expect(generateDefaultBranchName('Fix Login Bug')).toBe('cherry/fix-login-bug')
    expect(generateDefaultBranchName('', 'ab12cd')).toBe('cherry/worktree-ab12cd')
    expect(normalizeWorktreeBranchPrefix('feat')).toBe('feat/')
    expect(normalizeWorktreeBranchPrefix(' team/Dev// ')).toBe('team/dev/')
    expect(normalizeWorktreeBranchPrefix('   ')).toBe('cherry/')
    expect(generateDefaultBranchName('Fix Login Bug', undefined, 'feat')).toBe('feat/fix-login-bug')
    expect(generateDefaultBranchName('', 'ab12cd', 'team/dev')).toBe('team/dev/worktree-ab12cd')
  })

  it('enforces strict path containment against prefix traps and parent traversal', () => {
    expect(isPathStrictlyInside('/managed/root', '/managed/root/repo/branch-1')).toBe(true)
    expect(isPathStrictlyInside('/managed/root', '/managed/root')).toBe(false)
    expect(isPathStrictlyInside('/managed/root', '/managed/root-other/branch-1')).toBe(false)
    expect(isPathStrictlyInside('/managed/root', '/managed/root/../escape')).toBe(false)
  })
})
