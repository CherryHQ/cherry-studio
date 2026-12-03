import type { GitChangesErrorCode } from '@shared/ipc/errors/gitChanges'
import type { GitChangedFile, GitChangedFileKind, GitUndoStrategy } from '@shared/ipc/schemas/gitChanges'

export interface ParsedGitStatus {
  branch: string | null
  headOid: string | null
  isUnborn: boolean
  isDetached: boolean
  upstream: string | null
  ahead: number
  behind: number
  files: GitChangedFile[]
}

function resolveKind(indexStatus: string, worktreeStatus: string): GitChangedFileKind {
  if (indexStatus === 'R' || worktreeStatus === 'R') return 'renamed'
  if (indexStatus === 'C' || worktreeStatus === 'C') return 'copied'
  if (indexStatus === 'D' || worktreeStatus === 'D') return 'deleted'
  if (indexStatus === 'A') return 'added'
  return 'modified'
}

function resolveUndoStrategy(indexStatus: string, kind: GitChangedFileKind, isUnborn: boolean): GitUndoStrategy {
  if (kind === 'untracked') return 'trash_untracked'
  if (indexStatus === 'A' || (isUnborn && indexStatus !== '.')) return 'unstage_and_trash'
  return 'restore_head'
}

function buildEntry(
  rawPath: string,
  oldPath: string | undefined,
  xy: string,
  kind: GitChangedFileKind,
  isUnborn: boolean
): GitChangedFile {
  const indexStatus = xy[0] ?? '.'
  const worktreeStatus = xy[1] ?? '.'
  const hasStagedChanges = indexStatus !== '.' && indexStatus !== '?'
  const hasUnstagedChanges = worktreeStatus !== '.' && worktreeStatus !== '?'
  return {
    path: rawPath,
    ...(oldPath ? { oldPath } : {}),
    indexStatus,
    worktreeStatus,
    kind,
    hasStagedChanges,
    hasUnstagedChanges,
    hasMixedChanges: hasStagedChanges && hasUnstagedChanges,
    undoStrategy: resolveUndoStrategy(indexStatus, kind, isUnborn)
  }
}

/**
 * Parse `git -c core.quotePath=false status --porcelain=v2 --branch -z --untracked-files=all`.
 */
export function parseGitStatusPorcelainV2(stdout: string): ParsedGitStatus {
  const records = stdout.split('\0')
  let branch: string | null = null
  let headOid: string | null = null
  let isUnborn = false
  let isDetached = false
  let upstream: string | null = null
  let ahead = 0
  let behind = 0

  type PendingEntry = { rawPath: string; oldPath?: string; xy: string; kind: GitChangedFileKind }
  const pending: PendingEntry[] = []

  for (let i = 0; i < records.length; i++) {
    const record = records[i]
    if (!record) continue

    if (record.startsWith('# ')) {
      if (record.startsWith('# branch.oid ')) {
        const oid = record.slice('# branch.oid '.length).trim()
        if (oid === '(initial)') {
          isUnborn = true
          headOid = null
        } else {
          headOid = oid || null
        }
      } else if (record.startsWith('# branch.head ')) {
        const head = record.slice('# branch.head '.length).trim()
        if (head === '(detached)') {
          isDetached = true
          branch = null
        } else {
          branch = head || null
        }
      } else if (record.startsWith('# branch.upstream ')) {
        upstream = record.slice('# branch.upstream '.length).trim() || null
      } else if (record.startsWith('# branch.ab ')) {
        const match = /\+(\d+)\s+-(\d+)/u.exec(record)
        if (match) {
          ahead = Number.parseInt(match[1] ?? '0', 10)
          behind = Number.parseInt(match[2] ?? '0', 10)
        }
      }
      continue
    }

    if (record.startsWith('1 ')) {
      // Format: 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path> (8 space-separated prefixes + path)
      const parts = record.split(' ')
      const xy = parts[1] ?? '..'
      const rawPath = parts.slice(8).join(' ')
      if (rawPath) {
        pending.push({ rawPath, xy, kind: resolveKind(xy[0] ?? '.', xy[1] ?? '.') })
      }
      continue
    }

    if (record.startsWith('2 ')) {
      // Format: 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>
      const parts = record.split(' ')
      const xy = parts[1] ?? '..'
      const rawPath = parts.slice(9).join(' ')
      const origPath = records[i + 1]
      i += 1
      if (rawPath) {
        pending.push({
          rawPath,
          ...(origPath ? { oldPath: origPath } : {}),
          xy,
          kind: resolveKind(xy[0] ?? '.', xy[1] ?? '.')
        })
      }
      continue
    }

    if (record.startsWith('u ')) {
      // Format: u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = record.split(' ')
      const xy = parts[1] ?? 'UU'
      const rawPath = parts.slice(10).join(' ')
      if (rawPath) {
        pending.push({ rawPath, xy, kind: 'unmerged' })
      }
      continue
    }

    if (record.startsWith('? ')) {
      const rawPath = record.slice(2)
      if (rawPath) {
        pending.push({ rawPath, xy: '??', kind: 'untracked' })
      }
    }
  }

  return {
    branch,
    headOid,
    isUnborn,
    isDetached,
    upstream,
    ahead,
    behind,
    files: pending.map((item) => buildEntry(item.rawPath, item.oldPath, item.xy, item.kind, isUnborn))
  }
}

export function classifyPushError(stderr: string, stdout = ''): GitChangesErrorCode {
  const combined = `${stderr}\n${stdout}`.toLowerCase()

  if (
    combined.includes('could not read username') ||
    combined.includes('authentication failed') ||
    combined.includes('terminal prompts disabled') ||
    combined.includes('permission denied (publickey)') ||
    combined.includes('invalid credentials') ||
    combined.includes('http 401') ||
    combined.includes('not authenticated')
  ) {
    return 'GIT_CHANGES_PUSH_AUTH_FAILED'
  }

  if (
    combined.includes('returned error: 403') ||
    combined.includes('http 403') ||
    combined.includes('permission to ') ||
    (combined.includes('unable to access') && combined.includes('403')) ||
    combined.includes('write access to repository not granted')
  ) {
    return 'GIT_CHANGES_PUSH_FORBIDDEN'
  }

  if (
    combined.includes('non-fast-forward') ||
    (combined.includes('[rejected]') &&
      (combined.includes('fetch first') ||
        combined.includes('failed to push some refs') ||
        combined.includes('updates were rejected')))
  ) {
    return 'GIT_CHANGES_PUSH_NON_FAST_FORWARD'
  }

  return 'GIT_CHANGES_PUSH_FAILED'
}
