import type { WebviewTag } from 'electron'
import { memo, useCallback, useEffect, useSyncExternalStore } from 'react'

import { loggerService } from '@logger'
import { dataApiService } from '@renderer/data/DataApiService'
import { useDataChange } from '@renderer/data/hooks/useDataChange'
import { useAgentBrowserGuest } from '@renderer/hooks/agent/useAgentBrowserGuest'
import { useTabs } from '@renderer/hooks/tab'
import { useIpcOn } from '@renderer/ipc'
import {
  agentBrowserRuntimeService,
  type AgentBrowserRuntimeService
} from '@renderer/services/AgentBrowserRuntimeService'
import { getGuestAuthorizationKey } from '@renderer/utils/webviewGuest'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { getWebviewPartition } from '@shared/utils/webviewSecurity'

import { BrowserCursorOverlay } from './BrowserCursorOverlay'
import { WebviewHost } from './WebviewHost'
import { WebviewSurface } from './WebviewSurface'

const logger = loggerService.withContext('AgentBrowserRuntimeHost')

function clearMessageSelection(): void {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed) return
  const containers = document.querySelectorAll<HTMLElement>('#messages, .messages-container')
  if (!containers.length) return

  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index)
    for (const container of containers) {
      if (!range.intersectsNode(container)) continue
      selection.removeAllRanges()
      return
    }
  }
}

/** Window composition mounts this outside page Activity; the runtime owns its instances. */
export function AgentBrowserRuntimeHost() {
  useIpcOn('browser.guest.ensure_requested', ({ sessionId, url, pageId, action, activate }) => {
    if (action === 'navigate') agentBrowserRuntimeService.navigate(sessionId, pageId, url ?? 'about:blank')
    else agentBrowserRuntimeService.openPage(sessionId, url, undefined, { pageId, activate })
  })
  useIpcOn('browser.pane.open_requested', ({ sessionId, pageId }) => {
    if (pageId) agentBrowserRuntimeService.activate(sessionId, pageId)
  })
  useIpcOn('browser.page.execution', ({ sessionId, pageId, tabId, executing, webviewId }) => {
    const page = agentBrowserRuntimeService.get(sessionId, pageId)
    if (page?.guest && (page.bindingId === tabId || (!page.bindingId && page.guest.getWebContentsId() === webviewId)))
      agentBrowserRuntimeService.update(sessionId, { executing, bindingId: tabId }, pageId)
  })
  return <BrowserRuntimeHost runtime={agentBrowserRuntimeService} />
}

function BrowserRuntimeHost({ runtime }: { runtime: AgentBrowserRuntimeService }) {
  const { tabs } = useTabs()
  const ids = useSyncExternalStore(runtime.subscribe, runtime.getIds)
  useEffect(() => {
    runtime.reconcileOwners(new Set(tabs.map((tab) => tab.id)))
  }, [runtime, tabs])
  useEffect(() => () => runtime.dispose(), [runtime])
  useDataChange('/agent-sessions', (effects) => {
    const changed = effects.filter((effect) => effect.kind === 'membership')
    if (!changed.length) return
    for (const sessionId of runtime.getIds()) {
      if (!changed.some((effect) => !effect.entityIds || effect.entityIds.includes(sessionId))) continue
      void dataApiService.get(`/agent-sessions/${sessionId}`).catch((error) => {
        if (isDataApiNotFoundError(error)) runtime.close(sessionId)
        else logger.debug('Failed to check browser session owner', { sessionId, error })
      })
    }
  })

  return ids.map((sessionId) => <BrowserSessionGuests key={sessionId} sessionId={sessionId} runtime={runtime} />)
}

function BrowserSessionGuests({ sessionId, runtime }: { sessionId: string; runtime: AgentBrowserRuntimeService }) {
  const pages = useSyncExternalStore(runtime.subscribe, () => runtime.getPages(sessionId))
  return pages.map((page) => (
    <AgentBrowserGuest key={page.pageId} pageId={page.pageId} sessionId={sessionId} runtime={runtime} />
  ))
}

const AgentBrowserGuest = memo(function AgentBrowserGuest({
  sessionId,
  pageId,
  runtime
}: {
  sessionId: string
  pageId: string
  runtime: AgentBrowserRuntimeService
}) {
  const resource = useSyncExternalStore(runtime.subscribe, () => runtime.get(sessionId, pageId))
  const guest = resource?.guest ?? null
  const tabId = useAgentBrowserGuest(sessionId, guest, 0, undefined, pageId)
  useEffect(() => runtime.update(sessionId, { bindingId: tabId }, pageId), [runtime, sessionId, pageId, tabId])
  const onWebviewChange = useCallback(
    (webview: WebviewTag | null) =>
      runtime.update(
        sessionId,
        { guest: webview, ready: false, title: '', favicon: undefined, bindingId: undefined, executing: false },
        pageId
      ),
    [runtime, sessionId, pageId]
  )
  const onOverlaysChange = useCallback(
    (overlays: HTMLDivElement | null) => runtime.update(sessionId, { overlays }, pageId),
    [runtime, sessionId, pageId]
  )
  if (!resource) return null
  const { sourceUrl, securityProfile, anchor } = resource
  const authorization = getGuestAuthorizationKey(securityProfile, sourceUrl)
  return (
    <WebviewSurface
      anchor={anchor}
      guest={
        <WebviewHost
          key={authorization}
          id={`agent-browser:${sessionId}:${pageId}`}
          src={sourceUrl}
          reloadKey={resource.reloadKey}
          partition={getWebviewPartition(securityProfile)}
          allowPopups
          className="inline-flex h-full w-full bg-white"
          testId="webview-browser-guest"
          onWebviewChange={onWebviewChange}
          onDomReady={(webview) =>
            runtime.update(
              sessionId,
              { ready: true, loading: webview.isLoading(), url: webview.getURL(), title: webview.getTitle() },
              pageId
            )
          }
          onDidStartLoading={() => runtime.update(sessionId, { loading: true, failed: false }, pageId)}
          onDidFinishLoad={() => runtime.update(sessionId, { ready: true, loading: false }, pageId)}
          onDidStopLoading={() => runtime.update(sessionId, { loading: false }, pageId)}
          onDidStartNavigation={(event) => {
            if (event.isMainFrame && !event.isInPlace)
              runtime.update(sessionId, { title: '', favicon: undefined }, pageId, {
                startedNavigationUrl: event.url
              })
          }}
          onDidNavigate={(event) => {
            if (!('isMainFrame' in event) || event.isMainFrame)
              runtime.update(sessionId, { url: event.url }, pageId, { inPage: 'isMainFrame' in event })
          }}
          onPageTitleUpdated={(event) => runtime.update(sessionId, { title: event.title }, pageId)}
          onPageFaviconUpdated={(event) =>
            runtime.update(
              sessionId,
              { favicon: event.favicons.find((url) => /^https?:\/\//i.test(url) || url.startsWith('data:image/')) },
              pageId
            )
          }
          onDidFailLoad={(event) => {
            if (event.isMainFrame && event.errorCode !== -3)
              runtime.update(sessionId, { failed: true, ready: true, loading: false }, pageId)
          }}
          onClose={() => runtime.closePage(sessionId, pageId)}
        />
      }
      overlay={
        <>
          {tabId && guest && (
            <BrowserCursorOverlay
              key={tabId}
              sessionId={sessionId}
              tabId={tabId}
              guest={guest}
              active={!!anchor && resource.ready && !resource.failed}
              onPressed={clearMessageSelection}
            />
          )}
          <div ref={onOverlaysChange} className="contents" />
        </>
      }
    />
  )
})
