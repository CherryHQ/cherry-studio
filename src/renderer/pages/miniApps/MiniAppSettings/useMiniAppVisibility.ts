import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { useMiniApps } from '@renderer/hooks/useMiniApps'
import { toastAppError } from '@renderer/services/AppErrorDetailService'
import { toast } from '@renderer/services/toast'
import { isDataApiError, toDataApiError } from '@shared/data/api/errors'
import type { MiniApp } from '@shared/data/types/miniApp'

const logger = loggerService.withContext('useMiniAppVisibility')

/** A failed visibility change shown inside the open display-settings panel. */
export interface MiniAppVisibilityFailure {
  readonly title: string
  /** Localized explanation, such as how many rows of a bulk change failed. */
  readonly info?: string
  /** Set for server faults only; the panel offers Details with this raw cause. */
  readonly error?: unknown
  readonly operation: string
}

/**
 * Surface partial-failure errors from `setAppStatusBulk` /
 * `updateAppStatus` / `reorderMiniAppsByStatus` to the user. Without this,
 * upstream's `settleAndInvalidate` (which throws + invalidates the cache)
 * would be swallowed by the `void`-fired call sites — the optimistic UI
 * snaps back to the cache value with no toast, leaving the user wondering
 * what happened.
 */
function reportFailure(
  t: (key: string) => string,
  fallbackKey: string,
  operation: string,
  showInline: (failure: MiniAppVisibilityFailure) => boolean
) {
  return (err: unknown) => {
    const e = toDataApiError(err)
    if (isDataApiError(e)) {
      logger.error('mutation failed', { code: e.code, message: e.message })
    } else {
      logger.error('mutation failed', err as Error)
    }
    // A bulk write is always a 400; the row failure it carries decides whether this is a fault.
    const failure = isDataApiError(e.cause) ? e.cause : e
    const reason = (e.details as { reason?: unknown } | undefined)?.reason
    if (failure.isClientError) {
      const info = typeof reason === 'string' ? reason : e.message
      if (showInline({ title: t(fallbackKey), info, operation })) return
      toast.error({ title: t(fallbackKey), description: e.message, data: { suppressDetail: true } })
      return
    }
    const info = typeof reason === 'string' ? reason : undefined
    if (showInline({ title: t(fallbackKey), info, error: e, operation })) return
    toastAppError(t(fallbackKey), e, { source: 'miniapp', operation })
  }
}

/** Keeps a failed change inside the open panel and hands it to the toast once the panel is closed. */
function useVisibilityFailure(open: boolean) {
  const { t } = useTranslation()
  // The panel is modal and traps focus, so its failures stay inside it; once it closes they go to the toast.
  const [failure, setFailure] = useState<MiniAppVisibilityFailure | null>(null)
  const openRef = useRef(open)
  useLayoutEffect(() => {
    openRef.current = open
    if (!open) setFailure(null)
    return () => {
      openRef.current = false
    }
  }, [open])
  const showInline = useCallback((next: MiniAppVisibilityFailure) => {
    if (!openRef.current) return false
    setFailure(next)
    return true
  }, [])
  // Runs as each change starts, so a retry clears the notice of the change before it.
  const report = useCallback(
    (fallbackKey: string, operation: string) => {
      setFailure(null)
      return reportFailure(t, fallbackKey, operation, showInline)
    },
    [t, showInline]
  )
  const dismissFailure = useCallback(() => setFailure(null), [])

  return { failure, report, dismissFailure }
}

/**
 * Owns the visible / hidden list state for the mini-app display settings panel.
 *
 * The panel only ever sees the region-filtered subset of mini-apps, so we use
 * command-style writes (`updateAppStatus` / `setAppStatusBulk`) — every PATCH
 * names exactly the rows that should change. Region-hidden rows are simply not
 * referenced and therefore never touched. The previous declarative
 * `updateMiniApps(newList)` API tried to infer "rows to disable" from the
 * difference against the full enabled set and would sweep CN-only apps into
 * `disabled` whenever the user touched the Global view.
 */
export function useMiniAppVisibility(open: boolean) {
  const { miniApps, disabled, updateAppStatus, setAppStatusBulk, reorderMiniAppsByStatus } = useMiniApps()
  const { failure, report, dismissFailure } = useVisibilityFailure(open)

  const [visible, setVisible] = useState<MiniApp[]>(miniApps)
  const [hidden, setHidden] = useState<MiniApp[]>(disabled || [])

  // Resync local optimistic state with the upstream cache, but skip the resync
  // when the membership / order / status of every row is unchanged. Reordering
  // goes through `useReorder`, which writes an optimistic /mini-apps cache
  // update — replacing local state with that fresh reference mid-drop forces
  // Sortable to re-layout while dnd-kit's drop animation is still in flight,
  // producing a visible "snap back" before the item lands at its target.
  //
  // Compare by (appId, status) — id alone is too lax: a status flip from a
  // sibling action (e.g. right-clicking an app and picking "Add to Launchpad"
  // while this panel is open) leaves the membership identical but changes
  // status, and the local row's stale `status` then misclassifies the row in
  // `swap` / `reset` / `reorderVisible` filters that key off `a.status`.
  useEffect(() => {
    setVisible((prev) => (sameRowsByIdAndStatus(prev, miniApps) ? prev : miniApps))
    setHidden((prev) => (sameRowsByIdAndStatus(prev, disabled || []) ? prev : disabled || []))
  }, [miniApps, disabled])

  const swap = useCallback(() => {
    // Pinned rows are visible-by-design and the bulk update below intentionally
    // skips them. Mirror that filter in the optimistic state, AND put pinned
    // at the head of the new visible list — after the PATCH lands, the
    // service tail-assigns new orderKeys to the rows whose status flipped, so
    // the formerly-hidden rows sort to the bottom of `miniApps` while pinned
    // (whose orderKeys are unchanged) sort near the top. Matching that order
    // here keeps the resync a no-op and avoids the brief jump where pinned
    // would otherwise appear at the bottom for one render before snapping
    // back to the top.
    const movingToHidden = visible.filter((a) => a.status === 'enabled')
    const pinnedStays = visible.filter((a) => a.status === 'pinned')
    setVisible([...pinnedStays, ...hidden])
    setHidden(movingToHidden)
    setAppStatusBulk([
      ...movingToHidden.map((a) => ({ appId: a.appId, status: 'disabled' as const })),
      ...hidden.map((a) => ({ appId: a.appId, status: 'enabled' as const }))
    ]).catch(report('miniApps.update_partial_failure_generic', 'miniapp.update_status_bulk'))
  }, [hidden, visible, setAppStatusBulk, report])

  const reset = useCallback(() => {
    const newVisible = [...visible, ...hidden]
    setVisible(newVisible)
    setHidden([])
    // Promote everything currently hidden back to enabled — visible rows are
    // already enabled / pinned and are not touched.
    setAppStatusBulk(hidden.map((a) => ({ appId: a.appId, status: 'enabled' as const }))).catch(
      report('miniApps.update_partial_failure_generic', 'miniapp.update_status_bulk')
    )
  }, [visible, hidden, setAppStatusBulk, report])

  const hide = useCallback(
    (app: MiniApp) => {
      setVisible((v) => v.filter((a) => a.appId !== app.appId))
      setHidden((h) => [...h, app])
      updateAppStatus(app.appId, 'disabled').catch(report('miniApp.hide_failed', 'miniapp.update_status'))
    },
    [updateAppStatus, report]
  )

  const show = useCallback(
    (app: MiniApp) => {
      setHidden((h) => h.filter((a) => a.appId !== app.appId))
      setVisible((v) => [...v, app])
      updateAppStatus(app.appId, 'enabled').catch(report('miniApp.show_failed', 'miniapp.update_status'))
    },
    [updateAppStatus, report]
  )

  const reorderVisible = useCallback(
    (oldIndex: number, newIndex: number) => {
      if (oldIndex === newIndex) return
      const next = [...visible]
      const [moved] = next.splice(oldIndex, 1)
      next.splice(newIndex, 0, moved)
      setVisible(next)
      reorderMiniAppsByStatus('visible', next).catch(report('miniApp.reorder_failed', 'miniapp.reorder'))
    },
    [visible, reorderMiniAppsByStatus, report]
  )

  const reorderHidden = useCallback(
    (oldIndex: number, newIndex: number) => {
      if (oldIndex === newIndex) return
      const next = [...hidden]
      const [moved] = next.splice(oldIndex, 1)
      next.splice(newIndex, 0, moved)
      setHidden(next)
      reorderMiniAppsByStatus('disabled', next).catch(report('miniApp.reorder_failed', 'miniapp.reorder'))
    },
    [hidden, reorderMiniAppsByStatus, report]
  )

  return { visible, hidden, swap, reset, hide, show, reorderVisible, reorderHidden, failure, dismissFailure }
}

export type MiniAppVisibility = ReturnType<typeof useMiniAppVisibility>

function sameRowsByIdAndStatus(a: MiniApp[], b: MiniApp[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].appId !== b[i].appId) return false
    if (a[i].status !== b[i].status) return false
  }
  return true
}
