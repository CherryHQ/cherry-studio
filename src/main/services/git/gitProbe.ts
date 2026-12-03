import { lstat, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import type { GitRepoProbe } from './gitTypes'

const GITDIR_PREFIX_REGEX = /^gitdir:\s*(.+)$/i

async function resolveStartDirectory(startPath: string): Promise<string | null> {
  const trimmed = startPath.trim()
  if (!trimmed) return null
  const resolved = path.resolve(trimmed)
  try {
    const info = await stat(resolved)
    return info.isDirectory() ? resolved : path.dirname(resolved)
  } catch {
    return null
  }
}

async function inspectDotGitEntry(dir: string): Promise<GitRepoProbe | null> {
  const dotGitPath = path.join(dir, '.git')
  let entry
  try {
    entry = await lstat(dotGitPath)
  } catch {
    return null
  }

  if (entry.isDirectory()) {
    return {
      isRepo: true,
      kind: 'main',
      rootDir: dir,
      dotGitPath,
      gitDir: dotGitPath
    }
  }

  if (entry.isFile()) {
    try {
      const content = await readFile(dotGitPath, 'utf8')
      const firstLine = content.split(/\r?\n/u, 1)[0]?.trim() ?? ''
      const match = GITDIR_PREFIX_REGEX.exec(firstLine)
      const rawGitDir = match?.[1]?.trim()
      if (!rawGitDir) return { isRepo: false }
      return {
        isRepo: true,
        kind: 'worktree',
        rootDir: dir,
        dotGitPath,
        gitDir: path.resolve(dir, rawGitDir)
      }
    } catch {
      return { isRepo: false }
    }
  }

  return null
}

/**
 * Probe whether `startPath` resides inside a Git repository or linked worktree
 * using filesystem traversal only (never spawns a `git` subprocess).
 */
export async function probeGitRepo(startPath: string): Promise<GitRepoProbe> {
  let currentDir = await resolveStartDirectory(startPath)
  if (!currentDir) return { isRepo: false }

  for (;;) {
    const found = await inspectDotGitEntry(currentDir)
    if (found) return found
    const parentDir = path.dirname(currentDir)
    if (parentDir === currentDir) return { isRepo: false }
    currentDir = parentDir
  }
}
