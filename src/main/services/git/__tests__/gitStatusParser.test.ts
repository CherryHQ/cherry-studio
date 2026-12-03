import { describe, expect, it } from 'vitest'

import { classifyPushError, parseGitStatusPorcelainV2 } from '../gitStatusParser'

describe('parseGitStatusPorcelainV2', () => {
  it('parses branch metadata, ahead/behind, ordinary entries, renames, unmerged, and untracked files', () => {
    const raw = [
      '# branch.oid abc123def456',
      '# branch.head feat/git-changes',
      '# branch.upstream origin/feat/git-changes',
      '# branch.ab +2 -1',
      '1 MM N... 100644 100644 100644 1111111 2222222 src/app.ts',
      '1 A. N... 000000 100644 100644 0000000 3333333 src/new.ts',
      '2 R. N... 100644 100644 100644 4444444 4444444 R100 src/renamed.ts',
      'src/original.ts',
      'u UU N... 100644 100644 100644 100644 5555555 6666666 7777777 src/conflict.ts',
      '? notes/todo.md',
      ''
    ].join('\0')

    const parsed = parseGitStatusPorcelainV2(raw)

    expect(parsed.headOid).toBe('abc123def456')
    expect(parsed.branch).toBe('feat/git-changes')
    expect(parsed.upstream).toBe('origin/feat/git-changes')
    expect(parsed.ahead).toBe(2)
    expect(parsed.behind).toBe(1)
    expect(parsed.isUnborn).toBe(false)
    expect(parsed.isDetached).toBe(false)

    expect(parsed.files).toEqual([
      {
        path: 'src/app.ts',
        indexStatus: 'M',
        worktreeStatus: 'M',
        kind: 'modified',
        hasStagedChanges: true,
        hasUnstagedChanges: true,
        hasMixedChanges: true,
        undoStrategy: 'restore_head'
      },
      {
        path: 'src/new.ts',
        indexStatus: 'A',
        worktreeStatus: '.',
        kind: 'added',
        hasStagedChanges: true,
        hasUnstagedChanges: false,
        hasMixedChanges: false,
        undoStrategy: 'unstage_and_trash'
      },
      {
        path: 'src/renamed.ts',
        oldPath: 'src/original.ts',
        indexStatus: 'R',
        worktreeStatus: '.',
        kind: 'renamed',
        hasStagedChanges: true,
        hasUnstagedChanges: false,
        hasMixedChanges: false,
        undoStrategy: 'restore_head'
      },
      {
        path: 'src/conflict.ts',
        indexStatus: 'U',
        worktreeStatus: 'U',
        kind: 'unmerged',
        hasStagedChanges: true,
        hasUnstagedChanges: true,
        hasMixedChanges: true,
        undoStrategy: 'restore_head'
      },
      {
        path: 'notes/todo.md',
        indexStatus: '?',
        worktreeStatus: '?',
        kind: 'untracked',
        hasStagedChanges: false,
        hasUnstagedChanges: false,
        hasMixedChanges: false,
        undoStrategy: 'trash_untracked'
      }
    ])
  })

  it('handles unborn HEAD and detached HEAD states cleanly', () => {
    const unborn = parseGitStatusPorcelainV2(
      ['# branch.oid (initial)', '# branch.head main', '1 A. N... 000000 100644 0 0 111 init.txt', ''].join('\0')
    )
    expect(unborn.isUnborn).toBe(true)
    expect(unborn.headOid).toBeNull()
    expect(unborn.branch).toBe('main')
    expect(unborn.files[0]?.undoStrategy).toBe('unstage_and_trash')

    const detached = parseGitStatusPorcelainV2(['# branch.oid 1234567', '# branch.head (detached)', ''].join('\0'))
    expect(detached.isDetached).toBe(true)
    expect(detached.branch).toBeNull()
    expect(detached.headOid).toBe('1234567')
  })
})

describe('classifyPushError', () => {
  it('maps auth, 403 forbidden, non-fast-forward, and generic errors', () => {
    expect(
      classifyPushError("fatal: could not read Username for 'https://github.com': terminal prompts disabled")
    ).toBe('GIT_CHANGES_PUSH_AUTH_FAILED')
    expect(classifyPushError('remote: Permission to org/repo.git denied to user.\nfatal: HTTP 403')).toBe(
      'GIT_CHANGES_PUSH_FORBIDDEN'
    )
    expect(classifyPushError('! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs')).toBe(
      'GIT_CHANGES_PUSH_NON_FAST_FORWARD'
    )
    expect(classifyPushError('fatal: unable to connect to remote host')).toBe('GIT_CHANGES_PUSH_FAILED')
  })
})
