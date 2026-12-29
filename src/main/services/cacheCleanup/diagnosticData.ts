import fs from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import type { CacheCleanupGroupResult, CacheCleanupSizeSnapshot } from '@shared/types/cacheCleanupIpc'

import { clearLogs } from './logs'
import {
  type CacheCleanupIssue,
  captureStep,
  type CleanupStepResult,
  type CleanupTarget,
  collectOwnedTargets,
  inspectTarget,
  isNodeError,
  issue,
  measurePaths,
  removeCleanupTarget,
  statusFromSteps,
  toSizeSnapshot
} from './shared'

const logger = loggerService.withContext('CacheCleanup')

const CRASH_DUMP_MAX_DEPTH = 3
// Only match dump artifacts so Crashpad runtime metadata (settings.dat, metadata, lockfile) stays intact.
const CRASH_DUMP_FILE_PATTERN = /\.(dmp|dmp\.gz|txt)$/i

export type DiagnosticDataCleanupStatus = CacheCleanupGroupResult['status']

export interface DiagnosticDataCleanupResult {
  status: DiagnosticDataCleanupStatus
  bytesBefore: number | null
  bytesAfter: number | null
}

function getDiagnosticPaths() {
  return {
    logs: application.getPath('app.logs'),
    crashDumps: application.getPath('app.crash_dumps'),
    trace: application.getPath('feature.trace')
  }
}

export async function inspectDiagnosticData(signal?: AbortSignal): Promise<CacheCleanupSizeSnapshot> {
  const paths = getDiagnosticPaths()
  const measurement = await measurePaths(
    [
      { item: 'logs', path: paths.logs },
      { item: 'crash_dumps', path: paths.crashDumps },
      { item: 'trace', path: paths.trace }
    ],
    signal
  )
  return toSizeSnapshot(measurement, 'exact')
}

export async function collectCrashDumpCleanupTargets(
  crashDumpsRoot: string,
  signal?: AbortSignal
): Promise<{ targets: CleanupTarget[]; issues: CacheCleanupIssue[] }> {
  signal?.throwIfAborted()
  const rootStatus = await inspectTarget(crashDumpsRoot, 'crash_dumps', 'directory')
  if (rootStatus === 'missing') return { targets: [], issues: [] }
  if (rootStatus === 'invalid') return { targets: [], issues: [issue('crash_dumps', 'unsafe_target')] }

  const candidates: CleanupTarget[] = []
  const issues: CacheCleanupIssue[] = []
  const directories = [{ depth: 0, path: crashDumpsRoot }]

  while (directories.length > 0) {
    signal?.throwIfAborted()
    const directory = directories.pop()!
    let entries
    try {
      entries = await fs.readdir(directory.path, { withFileTypes: true })
    } catch (error) {
      signal?.throwIfAborted()
      if (isNodeError(error, 'ENOENT')) continue
      logger.warn('Failed to enumerate crash dump directory', { path: directory.path, error })
      issues.push(issue('crash_dumps', 'inspection_failed'))
      continue
    }
    signal?.throwIfAborted()

    for (const entry of entries) {
      const entryPath = path.join(directory.path, entry.name)
      if (entry.isSymbolicLink()) {
        logger.warn('Skipped symbolic-link entry inside crash dumps directory', { path: entryPath })
        issues.push(issue('crash_dumps', 'unsafe_target'))
        continue
      }
      if (entry.isDirectory() && directory.depth < CRASH_DUMP_MAX_DEPTH) {
        directories.push({ depth: directory.depth + 1, path: entryPath })
        continue
      }
      if (entry.isFile() && CRASH_DUMP_FILE_PATTERN.test(entry.name)) {
        candidates.push({ item: 'crash_dumps', path: entryPath, kind: 'file' })
      }
    }
  }

  const owned = await collectOwnedTargets(candidates)
  return { targets: owned.targets, issues: [...issues, ...owned.issues] }
}

function logsStatusToSteps(status: CacheCleanupGroupResult['status']): CleanupStepResult[] {
  if (status === 'partial') return [{ state: 'cleared' }, { state: 'skipped' }]
  return [{ state: status }]
}

async function clearDiagnosticTrace(tracePath: string): Promise<CleanupStepResult> {
  let existed = true
  try {
    await fs.lstat(tracePath)
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) existed = false
  }
  const step = await captureStep('trace', () => application.get('TraceStorageService').cleanLocalData())
  if (step.state === 'cleared' && !existed) return { state: 'not_found' }
  return step
}

export async function clearDiagnosticData(signal?: AbortSignal): Promise<DiagnosticDataCleanupResult> {
  signal?.throwIfAborted()
  const paths = getDiagnosticPaths()
  const before = await inspectDiagnosticData(signal)
  signal?.throwIfAborted()

  const steps: CleanupStepResult[] = []
  const logsResult = await clearLogs()
  steps.push(...logsStatusToSteps(logsResult.status))
  signal?.throwIfAborted()

  steps.push(await clearDiagnosticTrace(paths.trace))
  signal?.throwIfAborted()

  const crashPlan = await collectCrashDumpCleanupTargets(paths.crashDumps, signal)
  for (const target of crashPlan.targets) {
    signal?.throwIfAborted()
    steps.push(await removeCleanupTarget(target))
  }
  steps.push(
    ...crashPlan.issues.map(
      (item): CleanupStepResult => ({ state: item.code === 'inspection_failed' ? 'failed' : 'skipped' })
    )
  )
  signal?.throwIfAborted()

  const after = await inspectDiagnosticData(signal)
  return {
    status: statusFromSteps(steps),
    bytesBefore: before.bytes,
    bytesAfter: after.bytes
  }
}
