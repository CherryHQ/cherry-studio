import type { Git } from './git'

export interface PorcelainEntry {
  readonly path: string
  /** Original path for renames and copies; `null` otherwise. */
  readonly previousPath: string | null
  /** Index status letter; `' '` when the path has no staged change. */
  readonly index: string
  /** Worktree status letter; `' '` when the path has no unstaged change. */
  readonly worktree: string
  readonly untracked: boolean
  readonly conflicted: boolean
}

export interface PorcelainV2Status {
  readonly headOid: string | undefined
  /** Current local branch name, or `null` when detached. */
  readonly branch: string | null
  /** Raw `# branch.upstream` header from porcelain v2, or `null` when unset. */
  readonly rawUpstream: string | null
  /** True when Git emitted `# branch.ab`, confirming the upstream tracking ref resolves. */
  readonly hasUpstreamAb: boolean
  readonly ahead: number
  readonly behind: number
  readonly entries: readonly PorcelainEntry[]
  readonly untrackedPaths: readonly string[]
}

const UNMERGED_STATES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

/** Parses `git status --porcelain=v1 -z`; rename and copy entries carry their original path as the next field. */
export function parsePorcelainStatus(stdout: string): PorcelainEntry[] {
  const fields = stdout.split('\0')
  const entries: PorcelainEntry[] = []
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]
    if (field.length < 4 || field[2] !== ' ') continue
    const x = field[0]
    const y = field[1]
    const isRename = x === 'R' || x === 'C' || y === 'R' || y === 'C'
    const previousPath = isRename ? (fields[index + 1] ?? null) : null
    if (isRename) index += 1
    entries.push({
      path: field.slice(3),
      previousPath,
      index: x,
      worktree: y,
      untracked: x === '?' && y === '?',
      conflicted: UNMERGED_STATES.has(`${x}${y}`)
    })
  }
  return entries
}

function nthSpaceOffset(text: string, count: number): number {
  let pos = -1
  for (let i = 0; i < count; i++) {
    pos = text.indexOf(' ', pos + 1)
    if (pos < 0) return -1
  }
  return pos
}

function normalizePorcelainV2Code(ch: string): string {
  return ch === '.' ? ' ' : ch
}

/**
 * Parses `git status --porcelain=v2 --branch --ahead-behind -z`.
 * Extracts HEAD OID, branch name, upstream, ahead/behind counts, tracked/conflicted entries,
 * and untracked paths in one pass.
 */
export function parsePorcelainV2Status(stdout: string): PorcelainV2Status {
  const fields = stdout.split('\0')
  let headOid: string | undefined
  let branch: string | null = null
  let rawUpstream: string | null = null
  let hasUpstreamAb = false
  let ahead = 0
  let behind = 0
  const entries: PorcelainEntry[] = []
  const untrackedPaths: string[] = []

  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]
    if (!field) continue

    if (field.startsWith('# ')) {
      if (field.startsWith('# branch.oid ')) {
        const oid = field.slice('# branch.oid '.length).trim()
        headOid = oid && oid !== '(initial)' ? oid : undefined
      } else if (field.startsWith('# branch.head ')) {
        const head = field.slice('# branch.head '.length)
        branch = head && head !== '(detached)' ? head : null
      } else if (field.startsWith('# branch.upstream ')) {
        const upstream = field.slice('# branch.upstream '.length).trim()
        rawUpstream = upstream || null
      } else if (field.startsWith('# branch.ab ')) {
        const match = /^\+(\d+)\s+-(\d+)/.exec(field.slice('# branch.ab '.length).trim())
        if (match) {
          hasUpstreamAb = true
          ahead = Number.parseInt(match[1], 10) || 0
          behind = Number.parseInt(match[2], 10) || 0
        }
      }
      continue
    }

    if (field.startsWith('1 ') && field.length > 4) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const pathStart = nthSpaceOffset(field, 8)
      if (pathStart < 0) continue
      entries.push({
        path: field.slice(pathStart + 1),
        previousPath: null,
        index: normalizePorcelainV2Code(field[2]),
        worktree: normalizePorcelainV2Code(field[3]),
        untracked: false,
        conflicted: false
      })
      continue
    }

    if (field.startsWith('2 ') && field.length > 4) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>
      const pathStart = nthSpaceOffset(field, 9)
      const origPath = fields[index + 1] ?? null
      index += 1
      if (pathStart < 0) continue
      entries.push({
        path: field.slice(pathStart + 1),
        previousPath: origPath,
        index: normalizePorcelainV2Code(field[2]),
        worktree: normalizePorcelainV2Code(field[3]),
        untracked: false,
        conflicted: false
      })
      continue
    }

    if (field.startsWith('u ') && field.length > 4) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const pathStart = nthSpaceOffset(field, 10)
      if (pathStart < 0) continue
      entries.push({
        path: field.slice(pathStart + 1),
        previousPath: null,
        index: normalizePorcelainV2Code(field[2]),
        worktree: normalizePorcelainV2Code(field[3]),
        untracked: false,
        conflicted: true
      })
      continue
    }

    if (field.startsWith('? ')) {
      const filePath = field.slice(2)
      untrackedPaths.push(filePath)
      entries.push({
        path: filePath,
        previousPath: null,
        index: '?',
        worktree: '?',
        untracked: true,
        conflicted: false
      })
    }
  }

  return { headOid, branch, rawUpstream, hasUpstreamAb, ahead, behind, entries, untrackedPaths }
}

export async function readPorcelainStatus(
  git: Git,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<PorcelainEntry[]> {
  const stdout = await git.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd,
    signal,
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  })
  return parsePorcelainStatus(stdout)
}

export async function readPorcelainV2Status(
  git: Git,
  cwd: string,
  signal?: AbortSignal,
  opts?: { readonly timeoutMs?: number; readonly untrackedMode?: 'all' | 'normal' }
): Promise<PorcelainV2Status> {
  const mode = opts?.untrackedMode ?? 'all'
  const stdout = await git.run(
    ['status', '--porcelain=v2', '--branch', '--ahead-behind', '-z', `--untracked-files=${mode}`],
    {
      cwd,
      signal,
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {})
    }
  )
  return parsePorcelainV2Status(stdout)
}
