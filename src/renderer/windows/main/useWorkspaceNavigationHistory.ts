import { useLayoutEffect, useState } from 'react'

import type { Tab, TabsContextValue } from '@renderer/hooks/tab'
import { isPageTitledRoute, isTopLevelRoute } from '@renderer/utils/routeTitle'

const HISTORY_LIMIT = 100

function isSameDestination(first: Tab, second: Tab): boolean {
  return first.id === second.id && first.url === second.url && first.type === second.type
}

export function useWorkspaceNavigationHistory({
  activeTab,
  tabs,
  setActiveTab,
  updateTab
}: Pick<TabsContextValue, 'activeTab' | 'tabs' | 'setActiveTab' | 'updateTab'>) {
  const [history, setHistory] = useState<{ entries: Tab[]; index: number }>({ entries: [], index: -1 })

  useLayoutEffect(() => {
    if (!activeTab) return
    setHistory((previous) => {
      const current = previous.entries[previous.index]
      if (current === activeTab) return previous

      // A bare chat or work page can resolve to the active conversation after mounting.
      const resolvedConversation =
        current &&
        isPageTitledRoute(current.url) &&
        isTopLevelRoute(current.url) &&
        activeTab.url.startsWith(`${current.url}?`)
      if (
        current?.id === activeTab.id &&
        current.type === activeTab.type &&
        (current.url === activeTab.url || resolvedConversation)
      ) {
        return { ...previous, entries: previous.entries.toSpliced(previous.index, 1, activeTab) }
      }

      const entries = [...previous.entries.slice(0, previous.index + 1), activeTab].slice(-HISTORY_LIMIT)
      return { entries, index: entries.length - 1 }
    })
  }, [activeTab])

  const replaceEntry = (previousTab: Tab, nextTab: Tab) => {
    setHistory((previous) => {
      const current = previous.entries[previous.index]
      if (current?.id !== previousTab.id || current.url !== previousTab.url) return previous
      return { ...previous, entries: previous.entries.toSpliced(previous.index, 1, nextTab) }
    })
  }

  const canVisit = (entry: Tab) => {
    const target = tabs.find((tab) => tab.id === entry.id)
    return (
      target &&
      (!target.isPinned || isSameDestination(target, entry)) &&
      (!activeTab || !isSameDestination(activeTab, entry))
    )
  }
  const backIndex = history.entries.findLastIndex((entry, index) => index < history.index && canVisit(entry))
  const forwardIndex = history.entries.findIndex((entry, index) => index > history.index && canVisit(entry))

  const navigate = (index: number) => {
    const entry = history.entries[index]
    if (!entry || !canVisit(entry)) return
    const target = tabs.find((tab) => tab.id === entry.id)
    if (!target) return

    setHistory({ ...history, index })
    if (!isSameDestination(target, entry)) {
      updateTab(entry.id, {
        type: entry.type,
        url: entry.url,
        title: entry.title,
        icon: entry.icon,
        iconFallback: entry.iconFallback,
        metadata: entry.metadata,
        savedState: undefined
      })
    }
    if (target.id !== activeTab?.id || target.isDormant) setActiveTab(target.id)
  }

  return {
    navigation: {
      back: backIndex >= 0 ? () => navigate(backIndex) : undefined,
      forward: forwardIndex >= 0 ? () => navigate(forwardIndex) : undefined
    },
    replaceEntry
  }
}
