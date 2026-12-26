import { type FC, Profiler, type ProfilerOnRenderCallback, type ReactNode } from 'react'

export interface RenderCommit {
  id: string
  phase: 'mount' | 'update' | 'nested-update'
  actualDuration: number
  baseDuration: number
  startTime: number
  commitTime: number
}

export interface RenderDelta {
  commits: number
  renders: number
}

export interface RenderTracker {
  /**
   * Wraps a React subtree in `<React.Profiler>` and records every commit under `id`.
   * Place `Probe` inside a `memo` boundary (or pass a stable `children` element) when testing bail-outs.
   */
  Probe: FC<{ id: string; children: ReactNode }>
  /** Records a direct component render-function invocation (catches bail-out misses before commit). */
  recordRender: (id: string) => void
  /** Clears recorded commits and direct render counts for one `id` or all ids. */
  reset: (id?: string) => void
  /** Returns React Profiler commit records for `id` since mount or last `reset()`. */
  getCommits: (id: string) => readonly RenderCommit[]
  /** Returns React Profiler commit count for `id` since mount or last `reset()`. */
  getCommitCount: (id: string) => number
  /** Returns direct `recordRender(id)` invocation count since mount or last `reset()`. */
  getRenderCount: (id: string) => number
  /** Runs `action` synchronously and returns delta `{ commits, renders }` for `id`. */
  measureSync: (id: string, action: () => void) => RenderDelta
  /** Runs `action` (sync or async) and returns delta `{ commits, renders }` for `id`. */
  measure: (id: string, action: () => void | Promise<void>) => Promise<RenderDelta>
  /**
   * Asserts that running `action` triggers zero React commits and zero direct render invocations
   * for every tracked `id`. Prefer this delta check over brittle absolute render-count assertions.
   */
  expectStableDuring: (ids: string | readonly string[], action: () => void | Promise<void>) => Promise<void>
}

/**
 * Creates a scoped re-render isolation tracker combining `<React.Profiler>` commit capture
 * with optional direct render-invocation counts.
 */
export function createRenderTracker(): RenderTracker {
  const commitsById = new Map<string, RenderCommit[]>()
  const rendersById = new Map<string, number>()

  const onRender: ProfilerOnRenderCallback = (id, phase, actualDuration, baseDuration, startTime, commitTime) => {
    const list = commitsById.get(id) ?? []
    list.push({ id, phase, actualDuration, baseDuration, startTime, commitTime })
    commitsById.set(id, list)
  }

  const Probe: FC<{ id: string; children: ReactNode }> = ({ id, children }) => (
    <Profiler id={id} onRender={onRender}>
      {children}
    </Profiler>
  )

  const recordRender = (id: string) => {
    rendersById.set(id, (rendersById.get(id) ?? 0) + 1)
  }

  const reset = (id?: string) => {
    if (id === undefined) {
      commitsById.clear()
      rendersById.clear()
      return
    }
    commitsById.delete(id)
    rendersById.delete(id)
  }

  const getCommits = (id: string): readonly RenderCommit[] => commitsById.get(id) ?? []
  const getCommitCount = (id: string): number => commitsById.get(id)?.length ?? 0
  const getRenderCount = (id: string): number => rendersById.get(id) ?? 0

  const measureSync = (id: string, action: () => void): RenderDelta => {
    const beforeCommits = getCommitCount(id)
    const beforeRenders = getRenderCount(id)
    action()
    return {
      commits: getCommitCount(id) - beforeCommits,
      renders: getRenderCount(id) - beforeRenders
    }
  }

  const measure = async (id: string, action: () => void | Promise<void>): Promise<RenderDelta> => {
    const beforeCommits = getCommitCount(id)
    const beforeRenders = getRenderCount(id)
    await action()
    return {
      commits: getCommitCount(id) - beforeCommits,
      renders: getRenderCount(id) - beforeRenders
    }
  }

  const expectStableDuring = async (
    ids: string | readonly string[],
    action: () => void | Promise<void>
  ): Promise<void> => {
    const idList = typeof ids === 'string' ? [ids] : [...ids]
    const before = idList.map((id) => ({
      id,
      commits: getCommitCount(id),
      renders: getRenderCount(id)
    }))
    await action()
    const violations = before
      .map((entry) => ({
        id: entry.id,
        commits: getCommitCount(entry.id) - entry.commits,
        renders: getRenderCount(entry.id) - entry.renders
      }))
      .filter((delta) => delta.commits > 0 || delta.renders > 0)

    if (violations.length > 0) {
      const summary = violations.map((v) => `"${v.id}" (commits: +${v.commits}, renders: +${v.renders})`).join(', ')
      throw new Error(`Expected stable render boundaries, but observed unexpected re-renders on ${summary}`)
    }
  }

  return {
    Probe,
    recordRender,
    reset,
    getCommits,
    getCommitCount,
    getRenderCount,
    measureSync,
    measure,
    expectStableDuring
  }
}
