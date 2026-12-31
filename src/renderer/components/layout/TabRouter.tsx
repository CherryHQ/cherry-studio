import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { DialogPortalContainerProvider, PortalContainerProvider } from '@cherrystudio/ui'
import { CommandFocusScope } from '@renderer/components/command'
import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'
import { RouteErrorFallback } from '@renderer/components/layout/RouteErrorFallback'
import { TabIdProvider } from '@renderer/components/layout/TabIdProvider'
import { routeTree } from '@renderer/routeTree.gen'
import { presentedRouteService } from '@renderer/services/PresentedRouteService'
import type { AppRouter } from '@renderer/types/router'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import type { Tab } from '@shared/data/cache/cacheValueTypes'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

export interface TabKeepAliveRoute {
  readonly id: string
  readonly path: string
}

const DEFAULT_ROUTE_SLOT = 'default'

const DEFAULT_KEEP_ALIVE_ROUTES: readonly TabKeepAliveRoute[] = Object.entries(CONVERSATION_ROUTES).map(
  ([id, route]) => ({ id, path: route.path })
)

const resolveRouteSlot = (url: string, keepAliveRoutes: readonly TabKeepAliveRoute[]): string => {
  const parsed = parseAppRouteUrl(url)
  if (!parsed) return DEFAULT_ROUTE_SLOT
  const matched = keepAliveRoutes.find((route) => route.path === parsed.pathname)
  return matched ? matched.id : DEFAULT_ROUTE_SLOT
}

const isBareKeepAliveUrl = (url: string, keepAliveRoutes: readonly TabKeepAliveRoute[]): boolean => {
  const parsed = parseAppRouteUrl(url)
  if (!parsed) return false
  return (
    keepAliveRoutes.some((route) => route.path === parsed.pathname) &&
    parsed.searchParams.size === 0 &&
    (parsed.hash === '' || parsed.hash === '#')
  )
}

function sameRouteHref(first: string, second: string | undefined): boolean {
  if (first === second) return true
  const left = parseAppRouteUrl(first)
  const right = second ? parseAppRouteUrl(second) : undefined
  return (
    !!left &&
    !!right &&
    left.pathname === right.pathname &&
    left.searchParams.toString() === right.searchParams.toString() &&
    left.hash === right.hash
  )
}

const navigateRouterToHref = (router: AppRouter, href: string): Promise<void> => {
  // Parse query and hash separately because search validation can lose parameters
  // when the query is passed inside `to`.
  const parsed = parseAppRouteUrl(href)
  if (parsed) {
    return router.navigate({
      to: parsed.pathname,
      search: parsed.searchParams.size > 0 ? Object.fromEntries(parsed.searchParams) : undefined,
      hash: parsed.hash ? parsed.hash.slice(1) : undefined
    })
  }
  const [pathname, search] = href.split('?')
  return router.navigate({
    to: pathname,
    search: search ? Object.fromEntries(new URLSearchParams(search)) : undefined
  })
}

// The annotation keeps this in step with the registered `AppRouter`: options that change the
// router's type fail here instead of silently diverging from what pages are typed against.
type TabUrlChange = (url: string, options?: { replace: true }) => void

const createTabRouter = (
  url: string,
  interceptCrossSlotHref: (href: string, replace?: boolean) => boolean
): AppRouter => {
  const router: AppRouter = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [url] }),
    // defaultErrorComponent contains a route render error to its tab; without it the
    // error bubbles to the window-level boundary and tears down the whole window.
    defaultErrorComponent: RouteErrorFallback
  })

  const originalCommitLocation = router.commitLocation.bind(router)
  router.commitLocation = async (commitOpts) => {
    if (interceptCrossSlotHref(commitOpts.href, commitOpts.replace)) return
    return originalCommitLocation(commitOpts)
  }

  return router
}

interface TabRouteSlotProps {
  tabId: string
  slot: string
  keepAliveRoutes: readonly TabKeepAliveRoute[]
  initialUrl: string
  targetUrl?: string
  isActive: boolean
  isSlotSelected: boolean
  startCovered: boolean
  preload: boolean
  onSlotUrlChange: TabUrlChange
  onCrossSlotNavigate: TabUrlChange
}

const TabRouteSlot = ({
  tabId,
  slot,
  keepAliveRoutes,
  initialUrl,
  targetUrl,
  isActive,
  isSlotSelected,
  startCovered,
  preload,
  onSlotUrlChange,
  onCrossSlotNavigate
}: TabRouteSlotProps) => {
  const keepAliveRoutesRef = useRef(keepAliveRoutes)
  const isSlotSelectedRef = useRef(isSlotSelected)
  const isActiveRef = useRef(isActive)
  const targetUrlRef = useRef(targetUrl)
  const onSlotUrlChangeRef = useRef(onSlotUrlChange)
  const onCrossSlotNavigateRef = useRef(onCrossSlotNavigate)
  keepAliveRoutesRef.current = keepAliveRoutes
  isSlotSelectedRef.current = isSlotSelected
  targetUrlRef.current = targetUrl
  onSlotUrlChangeRef.current = onSlotUrlChange
  onCrossSlotNavigateRef.current = onCrossSlotNavigate
  useLayoutEffect(() => {
    isActiveRef.current = isActive
  }, [isActive])

  const replacementRef = useRef<{ from: string; to: string } | undefined>(undefined)
  // Each slot owns its router and replacement tracking for the same lifetime.
  const [router] = useState(() => {
    const router = createTabRouter(initialUrl, (nextHref, replace) => {
      if (resolveRouteSlot(nextHref, keepAliveRoutesRef.current) === slot) return false
      if (replace) onCrossSlotNavigateRef.current(nextHref, { replace: true })
      else onCrossSlotNavigateRef.current(nextHref)
      return true
    })
    let previousHref = router.history.location.href
    router.history.subscribe(({ action, location }) => {
      const previousReplacement = replacementRef.current
      replacementRef.current =
        action.type === 'REPLACE'
          ? {
              from: previousReplacement?.to === previousHref ? previousReplacement.from : previousHref,
              to: location.href
            }
          : undefined
      previousHref = location.href
    })
    return router
  })
  const [isResolving, setIsResolving] = useState(startCovered)

  useEffect(() => {
    // Hidden Activity defers RouterProvider effects, so warm the selected route ahead of time.
    if (preload) void router.load()
  }, [preload, router])

  useEffect(() => {
    const syncResolvedState = () => {
      const nextHref = router.state.location.href
      if (isActiveRef.current) presentedRouteService.recordPresentedRoute(nextHref)
      const replacement = replacementRef.current
      replacementRef.current = undefined
      setIsResolving(false)
      const target = targetUrlRef.current
      if (isSlotSelectedRef.current && nextHref !== target) {
        const historyHref = router.history.location.href
        // The resolved URL may re-encode search parameters without a history action.
        const replace =
          historyHref === target || (replacement?.to === historyHref && sameRouteHref(replacement.from, target))
        if (replace) {
          onSlotUrlChangeRef.current(nextHref, { replace: true })
        } else {
          onSlotUrlChangeRef.current(nextHref)
        }
      }
    }

    const unsubscribeResolved = router.subscribe('onResolved', syncResolvedState)
    if (router.state.status === 'idle' && router.state.matches.length > 0 && router.state.location.href === targetUrl) {
      setIsResolving(false)
    }
    return unsubscribeResolved
  }, [router, targetUrl])

  // Error toasts attribute a generic failure to the route the user is looking at.
  useEffect(() => {
    if (isActive) presentedRouteService.recordPresentedRoute(router.state.location.href)
  }, [isActive, router])

  useEffect(() => {
    if (!isSlotSelected || !targetUrl) return
    const currentHref = router.state.location.href
    if (targetUrl === currentHref) {
      if (router.state.status === 'idle') {
        setIsResolving(false)
      }
      return
    }

    // Returning to a bare keep-alive route from another primary nav entry restores the
    // keep-alive slot's existing conversation URL instead of overwriting it with bare defaults.
    if (
      slot !== DEFAULT_ROUTE_SLOT &&
      router.state.status === 'idle' &&
      isBareKeepAliveUrl(targetUrl, keepAliveRoutes) &&
      resolveRouteSlot(currentHref, keepAliveRoutes) === slot
    ) {
      setIsResolving(false)
      onSlotUrlChangeRef.current(currentHref)
      return
    }

    setIsResolving(true)
    void navigateRouterToHref(router, targetUrl)
  }, [isSlotSelected, keepAliveRoutes, router, slot, targetUrl])

  const contentRef = useRef<HTMLElement | null>(null)
  const [tabPortalContainer, setTabPortalContainer] = useState<HTMLElement | null>(null)
  // Latch the captured node across Activity hide/show: a hidden slot detaches the ref
  // (node === null) while its DOM node lives on, and clearing the container would
  // un-scope a still-open overlay/PageSidePanel to a full-window document.body portal.
  const captureTabPortalContainer = useCallback((node: HTMLElement | null) => {
    if (node) {
      contentRef.current = node
      setTabPortalContainer(node)
    }
  }, [])

  return (
    <CommandFocusScope rootRef={contentRef} active={isActive && !isResolving}>
      <KeepAliveActivity mode={isActive ? 'visible' : 'hidden'}>
        <TabIdProvider tabId={tabId} isActive={isActive} isRouteReady={!isResolving}>
          {/* This slot's content root is the portal target for overlays and PageSidePanel
            scoped to the slot (`relative` anchors the scoped panel's absolute layout), so a
            hidden tab or keep-alive route keeps its open surface hidden with its owning root. */}
          <div
            ref={captureTabPortalContainer}
            className="relative flex h-full min-h-0 w-full flex-1 flex-col"
            inert={isResolving}
            // Keep the route measurable while the pane supplies the only background during navigation.
            style={{ visibility: isResolving ? 'hidden' : undefined }}>
            <PortalContainerProvider container={tabPortalContainer}>
              <DialogPortalContainerProvider container={tabPortalContainer}>
                <RouterProvider router={router} />
              </DialogPortalContainerProvider>
            </PortalContainerProvider>
          </div>
        </TabIdProvider>
      </KeepAliveActivity>
    </CommandFocusScope>
  )
}

interface TabRouterProps {
  tab: Tab
  isActive: boolean
  onUrlChange: TabUrlChange
  keepAliveRoutes?: readonly TabKeepAliveRoute[]
  preload?: boolean
}

/**
 * TabRouter - Independent MemoryRouter per Tab, with Activity KeepAlive for configured routes
 *
 * Keeps configured primary routes mounted per tab via React 19's `Activity` once visited
 * so single-tab switching between primary workspaces toggles visibility rather than unmounting
 * and rebuilding the entire tree. Non-keep-alive routes share a single `'default'` slot.
 */
type KeepAliveSlotEntry = {
  initialUrl: string
  startCovered: boolean
}

export const TabRouter = ({
  tab,
  isActive,
  onUrlChange,
  preload = false,
  keepAliveRoutes = DEFAULT_KEEP_ALIVE_ROUTES
}: TabRouterProps) => {
  const [pendingCrossSlotUrl, setPendingCrossSlotUrl] = useState<{ baseTabUrl: string; nextUrl: string } | null>(null)
  const effectiveUrl =
    pendingCrossSlotUrl && pendingCrossSlotUrl.baseTabUrl === tab.url ? pendingCrossSlotUrl.nextUrl : tab.url
  const activeSlot = resolveRouteSlot(effectiveUrl, keepAliveRoutes)
  const [keepAliveSlots, setKeepAliveSlots] = useState<Record<string, KeepAliveSlotEntry>>(() =>
    activeSlot === DEFAULT_ROUTE_SLOT ? {} : { [activeSlot]: { initialUrl: effectiveUrl, startCovered: false } }
  )

  if (pendingCrossSlotUrl && pendingCrossSlotUrl.baseTabUrl !== tab.url) {
    setPendingCrossSlotUrl(null)
  }

  if (activeSlot !== DEFAULT_ROUTE_SLOT && !keepAliveSlots[activeSlot]) {
    const isInternalCrossSlot = pendingCrossSlotUrl?.nextUrl === effectiveUrl
    setKeepAliveSlots((prev) =>
      prev[activeSlot]
        ? prev
        : { ...prev, [activeSlot]: { initialUrl: effectiveUrl, startCovered: !isInternalCrossSlot } }
    )
  }

  const handleSlotUrlChange = useCallback<TabUrlChange>(
    (nextUrl, options) => {
      setPendingCrossSlotUrl((prev) => (prev ? { baseTabUrl: prev.baseTabUrl, nextUrl } : null))
      if (options) onUrlChange(nextUrl, options)
      else onUrlChange(nextUrl)
    },
    [onUrlChange]
  )

  const handleCrossSlotNavigate = useCallback<TabUrlChange>(
    (nextUrl, options) => {
      setPendingCrossSlotUrl({ baseTabUrl: tab.url, nextUrl })
      if (options) onUrlChange(nextUrl, options)
      else onUrlChange(nextUrl)
    },
    [onUrlChange, tab.url]
  )

  return (
    <>
      {keepAliveRoutes.map(({ id: slot }) => {
        const entry = keepAliveSlots[slot]
        if (!entry) return null
        const isSlotSelected = activeSlot === slot

        return (
          <TabRouteSlot
            key={`${tab.id}:${slot}`}
            tabId={tab.id}
            slot={slot}
            keepAliveRoutes={keepAliveRoutes}
            initialUrl={entry.initialUrl}
            targetUrl={isSlotSelected ? effectiveUrl : undefined}
            isActive={isActive && isSlotSelected}
            isSlotSelected={isSlotSelected}
            startCovered={entry.startCovered}
            preload={preload && isSlotSelected}
            onSlotUrlChange={handleSlotUrlChange}
            onCrossSlotNavigate={handleCrossSlotNavigate}
          />
        )
      })}
      {activeSlot === DEFAULT_ROUTE_SLOT && (
        <TabRouteSlot
          key={`${tab.id}:${DEFAULT_ROUTE_SLOT}`}
          tabId={tab.id}
          slot={DEFAULT_ROUTE_SLOT}
          keepAliveRoutes={keepAliveRoutes}
          initialUrl={effectiveUrl}
          targetUrl={effectiveUrl}
          isActive={isActive}
          isSlotSelected
          startCovered={false}
          preload={preload}
          onSlotUrlChange={handleSlotUrlChange}
          onCrossSlotNavigate={handleCrossSlotNavigate}
        />
      )}
    </>
  )
}
