import * as PierreReact from '@pierre/diffs/react'
import * as PierreWorker from '@pierre/diffs/worker'
import type { WorkerPoolManager } from '@pierre/diffs/worker'
import { type ReactNode, use, useEffect } from 'react'

import { loggerService } from '@logger'
import { useCodeStyle } from '@renderer/hooks/useCodeStyle'
import '@renderer/utils/pierreCodeTheme'
// oxlint-disable-next-line import/default -- Vite exports the worker URL for ?worker&url.
import fileEditorWorkerUrl from '@renderer/workers/fileEditor.worker.ts?worker&url'

const logger = loggerService.withContext('PierreWorkerPoolProvider')

/** Keep warm workers across rapid pane switches before freeing worker memory. */
export const PIERRE_WORKER_IDLE_TTL_MS = 120_000

const POOL_OPTIONS = {
  workerFactory: () => new Worker(fileEditorWorkerUrl, { type: 'module' }),
  poolSize: 1,
  onWorkerError: (event: Event) => {
    event.preventDefault()
    logger.error('Code highlighting worker failed', event)
  }
}

const HIGHLIGHTER_OPTIONS = { preferredHighlighter: 'highlights' as const, useTokenTransformer: true }

let sharedPool: WorkerPoolManager | null = null
let activeConsumerCount = 0
let idleTerminateTimer: ReturnType<typeof setTimeout> | null = null

function clearIdleTerminateTimer(): void {
  if (idleTerminateTimer !== null) {
    clearTimeout(idleTerminateTimer)
    idleTerminateTimer = null
  }
}

function readOptionalExport<T>(accessor: () => T | undefined): T | undefined {
  try {
    return accessor()
  } catch {
    // Partial test mocks wrap module namespaces in strict proxies that throw on omitted exports.
    return undefined
  }
}

function getOrCreateSharedPool(
  WorkerPoolManagerCtor: NonNullable<typeof PierreWorker.WorkerPoolManager>,
  theme: string
): WorkerPoolManager {
  clearIdleTerminateTimer()
  sharedPool ??= new WorkerPoolManagerCtor(POOL_OPTIONS, { ...HIGHLIGHTER_OPTIONS, theme })
  return sharedPool
}

function schedulePoolDisposalIfIdle(): void {
  if (activeConsumerCount > 0 || !sharedPool) return
  clearIdleTerminateTimer()
  idleTerminateTimer = setTimeout(() => {
    idleTerminateTimer = null
    if (activeConsumerCount === 0 && sharedPool) {
      sharedPool.terminate()
      sharedPool = null
    }
  }, PIERRE_WORKER_IDLE_TTL_MS)
}

/** Test-only reset to ensure clean worker pool teardown between test cases. */
export function resetPierreWorkerPoolForTesting(): void {
  clearIdleTerminateTimer()
  activeConsumerCount = 0
  if (sharedPool) {
    sharedPool.terminate()
    sharedPool = null
  }
}

function PierreWorkerPoolSingletonOwner({
  poolManagerCtor,
  WorkerPoolContext,
  children
}: {
  poolManagerCtor: NonNullable<typeof PierreWorker.WorkerPoolManager>
  WorkerPoolContext: NonNullable<typeof PierreReact.WorkerPoolContext>
  children: ReactNode
}) {
  const { activeCodeTheme: theme } = useCodeStyle()
  const pool = getOrCreateSharedPool(poolManagerCtor, theme)

  useEffect(() => {
    activeConsumerCount++
    clearIdleTerminateTimer()
    return () => {
      activeConsumerCount = Math.max(0, activeConsumerCount - 1)
      schedulePoolDisposalIfIdle()
    }
  }, [])

  useEffect(() => {
    void pool.setRenderOptions({ theme }).catch((error) => {
      logger.error('Failed to update code highlighting theme', error)
    })
  }, [pool, theme])

  return <WorkerPoolContext value={pool}>{children}</WorkerPoolContext>
}

function PierreWorkerPoolNestedAwareHost({
  poolManagerCtor,
  context,
  children
}: {
  poolManagerCtor: NonNullable<typeof PierreWorker.WorkerPoolManager>
  context: NonNullable<typeof PierreReact.WorkerPoolContext>
  children: ReactNode
}) {
  const existingPool = use(context)
  if (existingPool) return <>{children}</>
  return (
    <PierreWorkerPoolSingletonOwner poolManagerCtor={poolManagerCtor} WorkerPoolContext={context}>
      {children}
    </PierreWorkerPoolSingletonOwner>
  )
}

/**
 * Provides a nesting-safe shared Pierre highlighting worker pool with theme sync and idle TTL cleanup.
 * Degrades cleanly to pass-through rendering when Web Workers are unavailable (e.g. unit test mocks).
 */
export function PierreWorkerPoolProvider({ children }: { children: ReactNode }) {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') {
    return <>{children}</>
  }
  const WorkerPoolContext = readOptionalExport(() => PierreReact.WorkerPoolContext)
  const WorkerPoolManagerCtor = readOptionalExport(() => PierreWorker.WorkerPoolManager)
  if (!WorkerPoolContext || typeof WorkerPoolManagerCtor !== 'function') {
    return <>{children}</>
  }
  return (
    <PierreWorkerPoolNestedAwareHost poolManagerCtor={WorkerPoolManagerCtor} context={WorkerPoolContext}>
      {children}
    </PierreWorkerPoolNestedAwareHost>
  )
}
