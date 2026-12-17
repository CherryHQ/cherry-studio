import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { PluginCacheHandle } from '@cherrystudio/plugin-sdk/server'

import type { Git } from './git'
import {
  getWorkspaceCurrentBranch,
  inspectBranchSwitch,
  listCheckoutRefs,
  listGitRefs,
  pickerBranchName,
  probeWorkspaceHead
} from './refs'
import type {
  CachedRefsInput,
  CachedRefsResult,
  CurrentBranchInput,
  InspectSwitchInput,
  InspectSwitchResult,
  ListRefsInput,
  RefListResult
} from './rpcContract'

const FRESH_LIST_MS = 5_000
const MAX_WORKSPACES = 4
const PICKER_INDEX = 'ref-picker'

function workspaceKey(cwd: string) {
  return `${PICKER_INDEX}:${cwd}`
}

function checkoutConflict() {
  return new PluginError(PluginErrorCode.CONFLICT, 'Git checkout changed during inspection', {
    outcome: 'response-received'
  })
}

interface WorkspaceRefState {
  readonly cwd: string
  branch?: string | null
  probe?: ReturnType<typeof probeWorkspaceHead>
  list?: {
    limit: number
    snapshot?: { refs: RefListResult; freshUntil: number }
    request?: Promise<RefListResult>
  }
}

/** Only the picker can use a previous observation. Mutations and the VCS provider always read Git. */
export function createGitRefReader(git: Git, cache: PluginCacheHandle, signal: AbortSignal) {
  function invalidate() {
    // Different paths can share a checkout and linked worktree flags.
    for (const key of cache.get<Set<string>>(PICKER_INDEX) ?? []) cache.delete(key)
    cache.delete(PICKER_INDEX)
  }

  // The host cache survives reactivation, but the previous activation's jobs do not.
  invalidate()

  // Eviction can come from a different repository. Verify the caller's own checkout without repopulating the cache.
  async function retryUncached<T extends RefListResult | { branch: string | null }>(
    cwd: string,
    callerSignal: AbortSignal | undefined,
    read: (signal: AbortSignal) => Promise<T>
  ) {
    const request = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal
    request.throwIfAborted()
    const value = await read(request)
    request.throwIfAborted()
    const { branch } = await getWorkspaceCurrentBranch(git, cwd, request)
    request.throwIfAborted()
    if (branch !== ('branch' in value ? value.branch : value.currentBranch)) throw checkoutConflict()
    return value
  }

  function workspace(cwd: string): WorkspaceRefState {
    const key = workspaceKey(cwd)
    // Retain the last rows across idle periods so the picker can show them while Git refreshes.
    const keys = cache.get<Set<string>>(PICKER_INDEX) ?? new Set<string>()
    keys.delete(key)
    keys.add(key)
    if (keys.size > MAX_WORKSPACES) {
      const [oldest] = keys
      keys.delete(oldest)
      cache.delete(oldest)
    }
    cache.set(PICKER_INDEX, keys)
    const existing = cache.get<WorkspaceRefState>(key)
    if (existing) return existing
    const entry = { cwd }
    cache.set(key, entry)
    return entry
  }

  function probe(entry: WorkspaceRefState) {
    if (entry.probe) return entry.probe
    const { isInWorktree, head } = probeWorkspaceHead(git, entry.cwd, signal)
    const observed = head
      .then((branch) => {
        if (entry.branch !== branch && entry.list) entry.list.snapshot = undefined
        entry.branch = branch
        return branch
      })
      .finally(() => {
        entry.probe = undefined
      })
    entry.probe = { isInWorktree, head: observed }
    return entry.probe
  }

  // A failed refresh may keep the last rows visible, but must not make them fresh again.
  function expireList(entry: WorkspaceRefState) {
    if (entry.list?.snapshot) entry.list.snapshot.freshUntil = 0
  }

  async function loadRows(entry: WorkspaceRefState, limit: number, query?: string, readSignal = signal) {
    const { isInWorktree, head } = probe(entry)
    // A detached HEAD is still a valid checkout for choosing a worktree base.
    const rows = isInWorktree.then((isValid) =>
      isValid
        ? listCheckoutRefs(git, entry.cwd, { limit, query }, head, readSignal)
        : { items: [], totalCount: 0, currentBranch: null }
    )
    const [, result] = await Promise.all([head, rows])
    return result
  }

  function scan(entry: WorkspaceRefState, limit: number) {
    if (entry.list?.limit !== limit) entry.list = { limit }
    const list = entry.list
    if (list.request) return list.request
    expireList(entry)
    list.request = loadRows(entry, limit)
      .then((result) => {
        if (entry.branch === result.currentBranch)
          list.snapshot = { refs: result, freshUntil: Date.now() + FRESH_LIST_MS }
        return result
      })
      .finally(() => {
        list.request = undefined
      })
    return list.request
  }

  async function readList(
    initial: WorkspaceRefState,
    limit: number,
    caller?: { query?: string; signal?: AbortSignal }
  ) {
    const key = workspaceKey(initial.cwd)
    const query = caller?.query
    let entry = initial
    for (let attempt = 0; attempt < 2; attempt++) {
      caller?.signal?.throwIfAborted()
      // A preload may have completed between getCachedRefs and this call.
      const hit = query ? null : snapshot(entry, limit)
      if (hit && !hit.shouldRevalidate) return hit
      // Search observes the same HEAD, but its filtered rows never replace the complete list.
      const result = await (query ? loadRows(entry, limit, query, caller.signal) : scan(entry, limit))
      // A newer HEAD probe can start while this caller waits for a shared scan.
      if (entry.probe) await entry.probe.head
      const current = cache.get<WorkspaceRefState>(key)
      // A speculative preload belongs to its original record. Only a waiting picker can follow a replacement.
      if (!current || (current !== entry && !caller)) return
      if (current === entry && !current.probe && result.currentBranch === current.branch) return result
      entry = current
    }
    throw checkoutConflict()
  }

  function snapshot(entry: WorkspaceRefState, limit: number): CachedRefsResult {
    const list = entry.list
    if (list?.limit !== limit || !list.snapshot) return null
    const { refs, freshUntil } = list.snapshot
    return entry.probe || Date.now() >= freshUntil ? { ...refs, shouldRevalidate: true } : refs
  }

  return {
    async getCurrentBranch({ workspacePath, readMode, preloadLimit }: CurrentBranchInput, callerSignal?: AbortSignal) {
      if (!readMode && !preloadLimit) return getWorkspaceCurrentBranch(git, workspacePath, callerSignal)
      const entry = workspace(workspacePath)
      if (readMode === 'prefer-cache' && entry.branch) {
        // A worktree picker can open before the UI receives this reply and asks for a refresh.
        if (preloadLimit) expireList(entry)
        return { branch: entry.branch, shouldRevalidate: true as const }
      }
      const { head } = probe(entry)
      if (preloadLimit) {
        // A failed speculative read must leave the branch usable and the next open free to retry.
        void readList(entry, preloadLimit).catch(() => {})
      }
      const branch = await head
      if (cache.get(workspaceKey(workspacePath)) === entry) return { branch }
      return retryUncached(workspacePath, callerSignal, (request) =>
        getWorkspaceCurrentBranch(git, workspacePath, request)
      )
    },
    getCachedRefs({ parentPath, limit }: CachedRefsInput) {
      return snapshot(workspace(parentPath), limit)
    },
    async listRefs({ parentPath, limit, query }: ListRefsInput, callerSignal?: AbortSignal) {
      if (!limit) return listGitRefs(git, parentPath, { query, limit }, callerSignal)
      const result = await readList(workspace(parentPath), limit, { query, signal: callerSignal })
      if (result) return result
      return retryUncached(parentPath, callerSignal, (request) => {
        const probe = probeWorkspaceHead(git, parentPath, request)
        return loadRows({ cwd: parentPath, probe }, limit, query, request)
      })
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
      const current = cache.get<WorkspaceRefState>(workspaceKey(workspacePath))
      if (current && (current.branch !== branch || current.probe)) invalidate()
      return result
    },
    invalidate
  }
}
