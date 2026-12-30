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
  const deadline = Date.now() + input.timeoutMs
  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(), input.timeoutMs)
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal

  const remainingMs = (): number => {
    if (timeoutController.signal.aborted) {
      throw new PluginError(PluginErrorCode.TIMEOUT, `Tree snapshot timed out after ${input.timeoutMs}ms`, {
        outcome: 'unknown'
      })
    }
    const left = deadline - Date.now()
    if (left <= 0) {
      timeoutController.abort()
      throw new PluginError(PluginErrorCode.TIMEOUT, `Tree snapshot timed out after ${input.timeoutMs}ms`, {
        outcome: 'unknown'
      })
    }
    return left
  }

  let indexFile: string | undefined
  try {
    const changedPaths = (await readPorcelainStatus(git, root, effectiveSignal, remainingMs())).length
    if (changedPaths > input.maxFiles) {
      throw new PluginError(
        PluginErrorCode.QUOTA_EXCEEDED,
        `Working tree has ${changedPaths} changed paths, over the ${input.maxFiles} limit`,
        { outcome: 'response-received' }
      )
    }

    await mkdir(tempDir, { recursive: true })
    indexFile = path.join(tempDir, `index-${randomUUID()}`)
    const hasHead = await git.succeeds(['rev-parse', '--verify', '--quiet', 'HEAD'], {
      cwd: root,
      signal: effectiveSignal,
      timeoutMs: remainingMs()
    })

    const runInShadowIndex = (args: readonly string[]) =>
      git.run(args, {
        cwd: root,
        signal: effectiveSignal,
        env: { GIT_INDEX_FILE: indexFile! },
        timeoutMs: remainingMs()
      })

    if (hasHead) await runInShadowIndex(['read-tree', 'HEAD'])
    await runInShadowIndex(['add', '-A'])
    const treeOid = (await runInShadowIndex(['write-tree'])).trim()
    const headOid = hasHead
      ? (await git.run(['rev-parse', 'HEAD'], { cwd: root, signal: effectiveSignal, timeoutMs: remainingMs() })).trim()
      : null
    return { treeOid, headOid }
  } catch (error) {
    if (timeoutController.signal.aborted && !(error instanceof PluginError)) {
      throw new PluginError(PluginErrorCode.TIMEOUT, `Tree snapshot timed out after ${input.timeoutMs}ms`, {
        outcome: 'unknown',
        cause: error
      })
    }
    throw error
  } finally {
    clearTimeout(timer)
    if (indexFile) await rm(indexFile, { force: true }).catch(() => {})
  }
}
