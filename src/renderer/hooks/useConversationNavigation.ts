import { useMemo } from 'react'
import { v4 as uuid } from 'uuid'

import { type TabsContextValue, useOptionalTabsContext } from '@renderer/hooks/tab'
import { useWindowFrame } from '@renderer/hooks/useWindowFrame'
import { ipcApi } from '@renderer/ipc'
import type { ConversationAppId } from '@renderer/types/conversation'
import { getSidebarApp } from '@renderer/utils/sidebar'

export interface ConversationNavigation {
  /** Navigate in the current window, reusing its active tab in sidebar mode. */
  navigateToConversation: (key: string, title?: string, options?: { forceNew?: boolean }) => string | undefined
  /**
   * Open the conversation in a new tab by default. Pass forceNew: false to reuse its exact route. Detached windows return
   * `undefined` instead of creating a hidden internal tab.
   */
  openConversationTab: (key: string, title?: string, options?: { forceNew?: boolean }) => string | undefined
  /**
   * Open conversation `key` in the current tabs context when available; otherwise
   * open it in a detached window. Detached host windows always open elsewhere.
   */
  openConversation: (key: string, title?: string) => string | undefined
  /**
   * Open conversation `key` in a fresh detached window, leaving the current window's
   * tabs untouched. Unlike a tab detach this does not require `key` to be an open tab.
   */
  openConversationWindow: (key: string, title?: string) => void
}

function openConversationTabImpl(
  tabs: TabsContextValue | null,
  appId: ConversationAppId,
  key: string,
  title?: string,
  forceNew = true,
  preferCurrent = false
): string | undefined {
  const app = getSidebarApp(appId)
  if (!tabs || !app?.conversationRoute) return
  const url = app.conversationRoute.urlForKey(key)
  return (preferCurrent ? tabs.replaceActiveRoute(url, { title }) : undefined) ?? tabs.openTab(url, { forceNew, title })
}

function openConversationWindowImpl(appId: ConversationAppId, key: string, title?: string): void {
  const app = getSidebarApp(appId)
  if (!app?.conversationRoute) return
  // Mirrors TabsContext.detachTab's tab.detach payload, but with a fresh tab id and
  // without closing any current-window tab — this is "open elsewhere", not "move".
  void ipcApi.request('tab.detach', {
    id: uuid(),
    url: app.conversationRoute.urlForKey(key),
    title,
    type: 'route'
  })
}

/**
 * Single boundary for "navigate to a conversation tab" intents (chat topic / agent
 * session), bound to one app. Built on the SIDEBAR_APPS registry's key↔URL mapping
 * (`conversationRoute`), so pages and lists stop touching the tabs context, `openTab`, or URL
 * helpers directly.
 *
 * Degrades to no-ops when there is no TabsProvider (tests, detached popups) or when the
 * app has no `conversationRoute`.
 */
export function useConversationNavigation(appId: ConversationAppId): ConversationNavigation {
  const tabs = useOptionalTabsContext()
  const isDetachedWindowFrame = useWindowFrame().mode === 'window'

  return useMemo<ConversationNavigation>(
    () => ({
      navigateToConversation: (key, title, options) =>
        isDetachedWindowFrame ? undefined : openConversationTabImpl(tabs, appId, key, title, options?.forceNew, true),
      openConversationTab: (key, title, options) =>
        isDetachedWindowFrame ? undefined : openConversationTabImpl(tabs, appId, key, title, options?.forceNew),
      openConversation: (key, title) => {
        if (tabs && !isDetachedWindowFrame) return openConversationTabImpl(tabs, appId, key, title, true, true)
        openConversationWindowImpl(appId, key, title)
        return undefined
      },
      openConversationWindow: (key, title) => openConversationWindowImpl(appId, key, title)
    }),
    [appId, isDetachedWindowFrame, tabs]
  )
}
