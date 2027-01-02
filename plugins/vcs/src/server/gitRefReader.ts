import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { CancelledError, type QueryClient } from '@cherrystudio/plugin-sdk/server'

import type { Git } from './git'
import {
  inspectBranchSwitch,
  listCheckoutRefs,
  branchPage,
  listBranchPage,
  pickerBranchName,
  probeWorkspaceHead
} from './refs'
import { normalizeWorkspaceKeyPath } from './repo'
import type { RepoEngineRegistry } from './repoEngine'
import type {
  CachedRefsInput,
  CachedRefsResult,
  CurrentBranchInput,
  InspectSwitchInput,
  InspectSwitchResult,
  ListRefsInput,
  GitBranchPage
} from './rpcContract'

const FRESH_LIST_MS = 5_000
const MAX_WORKSPACES = 4
const PICKER_INDEX = 'ref-picker'

function needsPinnedRow(activeRef: string | undefined, branch: string | null | undefined) {
  return Boolean(activeRef && (!branch || activeRef !== `refs/heads/${branch}`))
}

function checkoutConflict() {
  return new PluginError(PluginErrorCode.CONFLICT, 'Git checkout changed during inspection', {
    outcome: 'response-received'
  })
}

interface Head {
  branch: string | null
  inWorktree: boolean
}

const headKey = (cwd: string) => [PICKER_INDEX, cwd, 'head'] as const
const listKey = (cwd: string, limit: number) => [PICKER_INDEX, cwd, 'list', limit] as const

/** Only the picker can use a previous observation. Mutations and the VCS provider always read Git. */
export function createGitRefReader(git: Git, client: QueryClient, lifetime: AbortSignal, engines?: RepoEngineRegistry) {
  const recent = new Set<string>()

  function invalidate(workspacePaths?: readonly string[]) {
    if (workspacePaths && workspacePaths.length > 0) {
      const normalized = new Set(workspacePaths.map((p) => normalizeWorkspaceKeyPath(p)))
      for (const cwd of normalized) {
        client.removeQueries({ queryKey: [PICKER_INDEX, cwd] })
        recent.delete(cwd)
      }
      return
    }
    // Worktrees can share both refs and checked-out branch flags.
    client.removeQueries({ queryKey: [PICKER_INDEX] })
    recent.clear()
  }

  function workspace(path: string) {
    lifetime.throwIfAborted()
    const cwd = normalizeWorkspaceKeyPath(path)
    recent.delete(cwd)
    recent.add(cwd)
    if (recent.size > MAX_WORKSPACES) {
      const [oldest] = recent
      recent.delete(oldest)
      client.removeQueries({ queryKey: [PICKER_INDEX, oldest] })
    }
    return cwd
  }

  const probe = (cwd: string) =>
    client.query({
      queryKey: headKey(cwd),
      staleTime: 0,
      queryFn: async ({ signal }) => {
        const { isInWorktree, head } = probeWorkspaceHead(git, cwd, signal)
        const [branch, inWorktree] = await Promise.all([head, isInWorktree])
        signal.throwIfAborted()
        const previous = client.getQueryData<Head>(headKey(cwd))
        if (previous && (previous.branch !== branch || previous.inWorktree !== inWorktree)) {
          client.removeQueries({
            queryKey: [PICKER_INDEX, cwd],
            predicate: (q) => q.queryKey[2] !== 'head' && q.state.fetchStatus === 'idle'
          })
        }
        return { branch, inWorktree }
      }
    })

  function readList(cwd: string, limit: number, pending?: Promise<Head>) {
    return client.query({
      queryKey: listKey(cwd, limit),
      staleTime: FRESH_LIST_MS,
      queryFn: async ({ signal }) => {
        const { branch, inWorktree } = await (pending ?? probe(cwd))
        signal.throwIfAborted()
        if (!inWorktree) return { items: [], totalCount: 0, currentBranch: null }
        const result = await listCheckoutRefs(
          git,
          cwd,
          { limit: Number.MAX_SAFE_INTEGER, forPicker: true },
          Promise.resolve(branch),
          signal,
          engines
        )
        signal.throwIfAborted()
        const latest = client.getQueryState<Head>(headKey(cwd))
        const current = latest?.fetchStatus === 'fetching' ? await probe(cwd) : latest?.data
        if (current?.branch !== branch || !current.inWorktree) throw checkoutConflict()
        return branchPage(result, limit)
      }
    })
  }

  return {
    async getCurrentBranch({ workspacePath, readMode, preloadLimit }: CurrentBranchInput, callerSignal?: AbortSignal) {
      callerSignal?.throwIfAborted()
      const cwd = workspace(workspacePath)
      const previous = client.getQueryData<Head>(headKey(cwd))
      if (readMode === 'prefer-cache' && previous?.branch) {
        if (preloadLimit) void client.invalidateQueries({ queryKey: listKey(cwd, preloadLimit), refetchType: 'none' })
        return { branch: previous.branch, shouldRevalidate: true as const }
      }
      const head = probe(cwd)
      // The label must not wait for the speculative list, which the picker can retry on demand.
      if (preloadLimit) void readList(cwd, preloadLimit, head).catch(() => {})
      const { branch } = await head
      callerSignal?.throwIfAborted()
      return { branch }
    },
    getCachedRefs({ parentPath, limit, activeRef }: CachedRefsInput): CachedRefsResult {
      const cwd = workspace(parentPath)
      const state = client.getQueryState<GitBranchPage>(listKey(cwd, limit))
      const page = state?.data
      if (!page || needsPinnedRow(activeRef, page.currentBranch)) return null
      const current = client.getQueryState<Head>(headKey(cwd))
      if (current?.data?.branch !== page.currentBranch) return null
      const stale =
        state.isInvalidated ||
        current.fetchStatus === 'fetching' ||
        state.fetchStatus === 'fetching' ||
        Date.now() - state.dataUpdatedAt >= FRESH_LIST_MS
      return stale ? { ...page, shouldRevalidate: true } : page
    },
    async listRefs(input: ListRefsInput, callerSignal?: AbortSignal) {
      const { parentPath, limit, query, activeRef, offset } = input
      const cwd = workspace(parentPath)
      for (let attempt = 0; ; attempt++) {
        callerSignal?.throwIfAborted()
        lifetime.throwIfAborted()
        const head = client.getQueryData<Head>(headKey(cwd))
        try {
          const page =
            !limit || offset || query || needsPinnedRow(activeRef, head?.branch)
              ? await client.query({
                  queryKey: [PICKER_INDEX, cwd, 'page', { limit, offset, query, activeRef }],
                  staleTime: FRESH_LIST_MS,
                  gcTime: FRESH_LIST_MS,
                  queryFn: ({ signal }) => listBranchPage(git, input, signal, engines)
                })
              : await readList(cwd, limit)
          callerSignal?.throwIfAborted()
          if (!activeRef || needsPinnedRow(activeRef, head?.branch) || !needsPinnedRow(activeRef, page.currentBranch))
            return page
          if (attempt) throw checkoutConflict()
        } catch (error) {
          // Only a waiting picker may follow a replaced checkout. Never restart a speculative preload.
          if (
            attempt ||
            !(
              error instanceof CancelledError ||
              (error instanceof PluginError && error.code === PluginErrorCode.CONFLICT)
            )
          )
            throw error
          if (!recent.has(cwd)) return listBranchPage(git, input, callerSignal, engines)
        }
      }
    },
    async inspectSwitch({ workspacePath, targetRef, targetKind }: InspectSwitchInput, callerSignal?: AbortSignal) {
      const readHead = () => pickerBranchName(git, workspacePath, callerSignal)
      const inspect = () => inspectBranchSwitch(git, workspacePath, targetRef, targetKind, callerSignal)
      // An external checkout can race the worktree and status reads without touching the plugin cache.
      const [before, initial] = await Promise.all([readHead(), inspect()])
      const branch = await readHead()
      const isConsistent = (otherHead: string | null, inspected: InspectSwitchResult) =>
        otherHead === branch && (!inspected.isCurrent || inspected.targetBranchName === branch)
      let result = initial
      if (!isConsistent(before, initial)) {
        result = await inspect()
        if (!isConsistent(await readHead(), result)) throw checkoutConflict()
      }
      const current = client.getQueryState<Head>(headKey(normalizeWorkspaceKeyPath(workspacePath)))
      if (current && (current.data?.branch !== branch || current.fetchStatus === 'fetching')) invalidate()
      return result
    },
    invalidate
  }
}
