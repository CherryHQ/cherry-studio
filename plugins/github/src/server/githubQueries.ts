import { type QueryClient, QueryObserver, type SurfaceReader } from '@cherrystudio/plugin-sdk/server'

import { repositoryName } from '../review'
import type { GitHubItemTarget, WorkspaceGitHubStatus } from './rpcContract'
import { normalizeGitHubHost } from './settings'

export const inboxPageLimit = 20
const capacity = {
  avatar: 128,
  auth: 20,
  credential: 20,
  checkout: 30,
  workspace: 30,
  repositories: 10,
  inbox: inboxPageLimit,
  issues: 20,
  pr: 50,
  prOverview: 50,
  prTimeline: 50,
  prChecks: 50,
  prFiles: 30,
  issue: 50,
  issueOverview: 50,
  issueComments: 50,
  summary: 50,
  files: 30,
  reports: 10,
  node: 100,
  reviewers: 40,
  labels: 40
}

export interface Resource {
  readonly kind: keyof typeof capacity
  readonly host: string
  /** Opaque login lifetime. No account names or credentials in query keys. */
  readonly identity?: string
  readonly repository?: string
  readonly number?: number
  readonly revision?: string
  readonly checkout?: string
  readonly candidates?: readonly { host: string; repository: string; identity: string }[]
  readonly branch?: string | null
  readonly session?: string
  readonly params?: unknown
}

export interface GitHubReader extends SurfaceReader {
  /** True when this read consumes a change already delivered to this page. */
  bind?(resource: Resource): boolean
}

export type ChangeTarget = Pick<GitHubItemTarget, 'host'> & Partial<GitHubItemTarget> & { branch?: string | null }
export function affectsItem(resource: Resource, result: unknown, kind: 'pr' | 'issue', target: ChangeTarget) {
  const { kind: projection, repository, number } = resource
  const host = normalizeGitHubHost(target.host)
  const name = target.owner && target.repo && repositoryName(target.owner, target.repo)
  if (projection === 'workspace') {
    if (kind !== 'pr') return false
    const status = result as WorkspaceGitHubStatus | undefined
    // A linked checkout can resolve to its upstream even when origin is a fork with the same PR number.
    if (status?.pr && status.host && status.owner && status.repo) {
      return (
        normalizeGitHubHost(status.host) === host &&
        (!name || repositoryName(status.owner, status.repo) === name) &&
        (!target.number || status.pr.number === target.number)
      )
    }
    if (target.branch && resource.branch !== target.branch) return false
    return (
      (host === resource.host && (!name || name === repository)) ||
      !!resource.candidates?.some((candidate) => host === candidate.host && (!name || candidate.repository === name))
    )
  }
  if (host !== resource.host || (name && repository && name !== repository)) return false
  if (kind === 'issue')
    return (
      projection === 'issues' ||
      ((projection === 'issue' || projection === 'issueOverview' || projection === 'issueComments') &&
        number === target.number)
    )
  if (projection === 'inbox') return true
  if (target.number && number !== target.number) return false
  return (
    projection === 'pr' ||
    projection === 'prOverview' ||
    projection === 'prTimeline' ||
    projection === 'prChecks' ||
    projection === 'prFiles' ||
    projection === 'summary' ||
    projection === 'node' ||
    (projection === 'files' && resource.revision === 'all')
  )
}

type Match = (resource: Resource, data: unknown) => boolean
export function invalidate(client: QueryClient, matches: Match) {
  const queries = client.getQueryCache().getAll()
  const affected = new Set(queries.filter((query) => matches(query.queryKey[0] as Resource, query.state.data)))
  const filters = { predicate: (query: (typeof queries)[number]) => affected.has(query) }
  // A pending first read would otherwise satisfy the write. An Agent cannot fall back across a write.
  void client.cancelQueries(filters, { silent: true })
  for (const query of affected) if ((query.queryKey[0] as Resource).kind === 'workspace') query.reset()
  return client.invalidateQueries(filters)
}

export function trim(client: QueryClient, kind: Resource['kind']) {
  const cache = client.getQueryCache()
  const all = cache.findAll({ queryKey: [{ kind }] })
  const extra = all.length - capacity[kind]
  if (extra <= 0) return
  const idle = all
    .filter((query) => !query.getObserversCount() && query.state.fetchStatus === 'idle')
    .sort((a, b) => a.state.dataUpdatedAt - b.state.dataUpdatedAt)
  for (const query of idle.slice(0, extra)) cache.remove(query)
}

// Partial data may be shown to the requester, but must never displace the last complete answer.
class PartialResult<T> extends Error {
  constructor(readonly value: T) {
    super('Incomplete GitHub result')
  }
}

interface ReadOptions<T> {
  readonly complete?: (value: T) => boolean
  readonly signal?: AbortSignal
  readonly reader?: GitHubReader
  readonly staleTime?: number
  readonly gcTime?: number
  readonly refresh?: boolean
}

export async function readGitHub<T>(
  client: QueryClient,
  resource: Resource,
  load: (signal: AbortSignal) => Promise<T>,
  { signal, reader, staleTime = 30_000, gcTime, refresh, complete }: ReadOptions<T> = {}
): Promise<T> {
  signal?.throwIfAborted()
  reader?.signal.throwIfAborted()
  const queryKey = [resource] as const
  const options = {
    queryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const result = await load(signal)
      signal.throwIfAborted()
      if (complete && !complete(result)) throw new PartialResult(result)
      return result
    },
    staleTime,
    ...(gcTime !== undefined && { gcTime })
  }
  // A waiting RPC keeps a shared fetch alive even if the last visible subscriber closes.
  const observer = new QueryObserver(client, {
    ...options,
    enabled: !!reader,
    refetchOnMount: false,
    retryOnMount: false,
    notifyOnChangeProps: ['data', 'error']
  })
  const query = observer.getCurrentQuery()
  let ready = false
  let failed = query.state.status === 'error'
  const unsubscribe = observer.subscribe((result) => {
    if (result.isFetching || result.isPending) return
    // Slots remount on revision. Pages can consume the exact failed attempt instead.
    const repeatedFailure = !reader?.bind && failed && result.isError
    failed = result.isError
    if (reader && ready && !reader.signal.aborted && !repeatedFailure) reader.changed()
  })
  const delivered = reader?.bind?.(query.queryKey[0])
  let released = false
  const release = () => {
    if (released) return
    released = true
    reader?.signal.removeEventListener('abort', release)
    unsubscribe()
    trim(client, resource.kind)
  }
  reader?.signal.addEventListener('abort', release, { once: true })
  // Cancellation stops this caller promptly. QueryObserver cancels the loader only on last release.
  const waiting = signal && reader ? AbortSignal.any([signal, reader.signal]) : (signal ?? reader?.signal)
  let abort: (() => void) | undefined
  try {
    // A revision reports the completed attempt. Re-running a failed read here wakes the other windows again.
    if (delivered && !refresh && query.state.fetchStatus === 'idle' && query.state.status === 'error') {
      throw query.state.error
    }
    const fetch = () => client.query({ ...options, staleTime: refresh ? 0 : staleTime })
    const data = await (waiting
      ? new Promise<T>((resolve, reject) => {
          abort = () => {
            release()
            reject(waiting.reason)
          }
          if (waiting.aborted) return abort()
          else waiting.addEventListener('abort', abort, { once: true })
          fetch().then(resolve, reject)
        })
      : fetch())
    waiting?.throwIfAborted()
    return data
  } catch (error) {
    waiting?.throwIfAborted()
    if (error instanceof PartialResult) return error.value
    throw error
  } finally {
    ready = true
    if (abort) waiting?.removeEventListener('abort', abort)
    if (!reader && !signal?.aborted) release()
  }
}
