import type { VcsScope } from '@cherrystudio/plugin-sdk'
import { type QueryClient, QueryObserver, type SurfaceSlotReader } from '@cherrystudio/plugin-sdk/server'

import type { VcsChangedFile, VcsProvider, VcsStatus } from '../contract'
import { availableStatus, comparisonScope, type createDiffScopes, VCS_WORKING_SCOPE_ID } from './diffScopes'
import { normalizeWorkspaceKeyPath } from './repo'

export interface ChangesOverview {
  status: VcsStatus
  working: readonly VcsChangedFile[]
  files: readonly VcsChangedFile[]
  comparison?: VcsScope
}

const checkoutKey = (path: string) => ['changes', normalizeWorkspaceKeyPath(path)] as const

/** The summary and native controls share in-flight work. A later focus may follow an external edit. */
export function createChangesReader(
  client: QueryClient,
  provider: VcsProvider,
  diff: ReturnType<typeof createDiffScopes>
) {
  async function read<T>(
    path: string,
    projection: string,
    signal: AbortSignal,
    load: (signal: AbortSignal) => Promise<T>
  ) {
    signal.throwIfAborted()
    const options = {
      queryKey: [...checkoutKey(path), projection],
      staleTime: 0,
      queryFn: ({ signal }: { signal: AbortSignal }) => load(signal)
    }
    // Keep the loader alive until its last waiting caller leaves.
    const observer = new QueryObserver(client, { ...options, enabled: false })
    const release = observer.subscribe(() => {})
    signal.addEventListener('abort', release, { once: true })
    try {
      const result = await client.query(options)
      signal.throwIfAborted()
      return result
    } finally {
      signal.removeEventListener('abort', release)
      release()
    }
  }
  const files = (path: string, signal: AbortSignal, scopeId: string) =>
    read(path, scopeId, signal, (child) => diff.files(path, scopeId, child))
  async function overview(path: string, sessionId: string, signal: AbortSignal): Promise<ChangesOverview | undefined> {
    const status = await read(path, 'status', signal, (child) => provider.getStatus(path, { signal: child })).catch(
      (error) => availableStatus(error, signal)
    )
    if (!status) return
    const ref = await read(path, 'base:' + sessionId, signal, (child) => diff.targetRef(path, sessionId, child))
    const comparison = comparisonScope(status, ref)
    const target = comparison && comparison.id.length <= 256 ? comparison : undefined
    const [working, compared] = await Promise.all([
      status.dirtyCount ? files(path, signal, VCS_WORKING_SCOPE_ID) : [],
      target ? files(path, signal, target.id).catch(() => undefined) : undefined
    ])
    signal.throwIfAborted()
    return { status, working, files: compared ?? working, comparison: compared ? target : undefined }
  }
  function watch(path: string, reader: SurfaceSlotReader) {
    reader.signal.throwIfAborted()
    const [, checkout] = checkoutKey(path)
    let queued = false
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.type !== 'removed' || queued) return
      const [group, key] = event.query.queryKey
      if (group !== 'changes' || key !== checkout) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (!reader.signal.aborted) reader.changed()
      })
    })
    reader.signal.addEventListener('abort', unsubscribe, { once: true })
  }
  return {
    overview,
    files,
    watch,
    invalidate: (path: string) => client.removeQueries({ queryKey: checkoutKey(path) })
  }
}
