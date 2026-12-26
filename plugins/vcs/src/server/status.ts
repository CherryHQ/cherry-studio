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
