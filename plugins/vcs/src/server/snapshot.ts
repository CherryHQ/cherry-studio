import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import type { VcsCaptureTreeSnapshotInput, VcsTreeSnapshot } from '../contract'
import type { Git } from './git'
import { readPorcelainStatus } from './status'

/**
 * Writes the working tree into a throwaway index so the snapshot never touches
 * the repository's real index or `HEAD`.
 */
export async function captureTreeSnapshot(
  git: Git,
  root: string,
  tempDir: string,
  input: VcsCaptureTreeSnapshotInput,
  signal?: AbortSignal
): Promise<VcsTreeSnapshot> {
  const changedPaths = (await readPorcelainStatus(git, root, signal)).length
  if (changedPaths > input.maxFiles) {
    throw new PluginError(
      PluginErrorCode.QUOTA_EXCEEDED,
      `Working tree has ${changedPaths} changed paths, over the ${input.maxFiles} limit`,
      { outcome: 'response-received' }
    )
  }

  await mkdir(tempDir, { recursive: true })
  const indexFile = path.join(tempDir, `index-${randomUUID()}`)
  const exec = { cwd: root, signal, env: { GIT_INDEX_FILE: indexFile }, timeoutMs: input.timeoutMs }
  const hasHead = await git.succeeds(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, signal })

  try {
    if (hasHead) await git.run(['read-tree', 'HEAD'], exec)
    await git.run(['add', '-A'], exec)
    const treeOid = (await git.run(['write-tree'], exec)).trim()
    const headOid = hasHead ? (await git.run(['rev-parse', 'HEAD'], { cwd: root, signal })).trim() : null
    return { treeOid, headOid }
  } finally {
    await rm(indexFile, { force: true }).catch(() => {})
  }
}
