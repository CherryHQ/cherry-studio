import type { VcsScope } from '@cherrystudio/plugin-sdk'
import { type QueryClient, QueryObserver, type SurfaceSlotReader } from '@cherrystudio/plugin-sdk/server'

import type { VcsChangedFile, VcsStatus } from '../contract'
import { availableStatus, comparisonScope, type createDiffScopes, VCS_WORKING_SCOPE_ID } from './diffScopes'
import { normalizeWorkspaceKeyPath } from './repo'
import type { CheckoutStatusSnapshot, RepoEngineRegistry } from './repoEngine'
import type { GitVcsProvider } from './vcsProvider'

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
  provider: Pick<GitVcsProvider, 'getStatus' | 'getStatusSnapshot' | 'getDiffSummary' | 'getDiffSummaryWithHints'> &
    Partial<Pick<GitVcsProvider, 'engines'>>,
  diff: ReturnType<typeof createDiffScopes>,
  opts?: { readonly engines?: RepoEngineRegistry }
) {
  const engines = opts?.engines ?? provider.engines

  async function resolveFreshness(path: string, signal: AbortSignal): Promise<{ staleTime: number; genKey?: string }> {
    if (!engines) return { staleTime: 0 }
    const resolved = await engines.resolve(path, signal).catch(() => null)
    if (!resolved) return { staleTime: 0 }
    const tracker = resolved.engine.tracker(resolved.repo.root, resolved.repo.gitDir)
    const metaChanged = await tracker.syncGitMetaFingerprint()
    if (metaChanged) {
      resolved.engine.meta.invalidate()
      client.removeQueries({ queryKey: checkoutKey(path), predicate: (q) => q.state.fetchStatus === 'idle' })
    }
    if (tracker.isGenerationFreshnessEnabled) {
      return { staleTime: Number.POSITIVE_INFINITY, genKey: tracker.generationKey }
    }
    return { staleTime: 0 }
  }

  async function read<T>(
    path: string,
    projection: string,
    signal: AbortSignal,
    load: (signal: AbortSignal) => Promise<T>
  ) {
    signal.throwIfAborted()
    const { staleTime, genKey } = await resolveFreshness(path, signal)
    signal.throwIfAborted()
    const queryKey = genKey ? [...checkoutKey(path), projection, genKey] : [...checkoutKey(path), projection]
    const options = {
      queryKey,
      staleTime,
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
  const statusSnapshot = (path: string, signal: AbortSignal): Promise<CheckoutStatusSnapshot> =>
    read(path, 'status', signal, (child) => provider.getStatusSnapshot(path, { signal: child }))
  const files = (
    path: string,
    signal: AbortSignal,
    scopeId: string,
    hints?: {
      readonly untrackedPaths?: readonly string[]
      readonly knownHeadOid?: string | null
      readonly workingSummary?: readonly VcsChangedFile[]
    }
  ) => read(path, scopeId, signal, (child) => diff.files(path, scopeId, child, hints))
  async function overview(path: string, sessionId: string, signal: AbortSignal): Promise<ChangesOverview | undefined> {
    const snapshot = await statusSnapshot(path, signal).catch((error) => availableStatus(error, signal))
    if (!snapshot) return
    const { status, untrackedPaths, headOid } = snapshot
    const ref = await read(path, 'base:' + sessionId, signal, (child) => diff.targetRef(path, sessionId, child))
    const comparison = comparisonScope(status, ref)
    const target = comparison && comparison.id.length <= 256 ? comparison : undefined
    const sharedHints = { untrackedPaths, knownHeadOid: headOid ?? null }
    // Compute working first when both are needed so `target` can reuse `working` if mergeBase === headOid.
    const working = status.dirtyCount ? await files(path, signal, VCS_WORKING_SCOPE_ID, sharedHints) : []
    const compared = target
      ? await files(path, signal, target.id, { ...sharedHints, workingSummary: working }).catch(() => undefined)
      : undefined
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
    status: (path: string, signal: AbortSignal) => statusSnapshot(path, signal).then((snap) => snap.status),
    statusSnapshot,
    overview,
    files,
    watch,
    invalidate: (path: string) => client.removeQueries({ queryKey: checkoutKey(path) })
  }
}
