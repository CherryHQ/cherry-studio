import { Pin } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { useReadCache } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import {
  listChatDraftPresenceTopicIds,
  readChatDraftPresence
} from '@renderer/components/composer/variants/chat/chatDraftCache'
import { DiscardChangesDialog } from '@renderer/components/DiscardChangesDialog'
import { BackToMainWindowIcon } from '@renderer/components/icons/WindowIcons'
import NavbarIcon from '@renderer/components/NavbarIcon'
import { type Tab, useTabs } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import { cn } from '@renderer/utils/style'
import type { Topic } from '@shared/data/types/topic'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

const logger = loggerService.withContext('SubWindowControls')

interface PendingDiscard {
  tab: Tab
  activeTopicId: string | null
  draftTopicIds: string[]
}

export const SubWindowControls = () => {
  const { t } = useTranslation()
  const { tabs, activeTabId } = useTabs()
  const readCache = useReadCache()
  const [pinned, setPinned] = useState(false)
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscard | null>(null)
  const [fetchedTopicNames, setFetchedTopicNames] = useState<Record<string, string>>({})

  const handleTogglePin = async () => {
    const next = !pinned
    const ok = await ipcApi.request('window.sub.set_always_on_top', next)
    if (ok) setPinned(next)
  }

  const attachTab = (tab: Tab) => {
    ipcApi.request('tab.attach', tab).catch((err) => {
      logger.error('Back to main window failed', err as Error)
    })
  }

  const handleBackToMain = () => {
    const tab = tabs.find((tabItem) => tabItem.id === activeTabId) ?? tabs[0]
    if (!tab) return
    const route = tab.type === 'route' ? parseAppRouteUrl(tab.url) : null
    const activeTopicId =
      route?.pathname === CONVERSATION_ROUTES.assistant.path
        ? route.searchParams.get(CONVERSATION_ROUTES.assistant.keyParam)
        : null
    const draftTopicIds = listChatDraftPresenceTopicIds()
    if (activeTopicId && !draftTopicIds.includes(activeTopicId) && readChatDraftPresence(activeTopicId)) {
      draftTopicIds.unshift(activeTopicId)
    } else if (activeTopicId) {
      const activeIndex = draftTopicIds.indexOf(activeTopicId)
      if (activeIndex > 0) {
        draftTopicIds.splice(activeIndex, 1)
        draftTopicIds.unshift(activeTopicId)
      }
    }
    if (draftTopicIds.length > 0) {
      setFetchedTopicNames({})
      setPendingDiscard({ tab, activeTopicId, draftTopicIds })
      return
    }
    attachTab(tab)
  }

  const cachedTopicNames = useMemo(() => {
    if (!pendingDiscard) return {}
    const names: Record<string, string> = {}
    for (const topicId of pendingDiscard.draftTopicIds) {
      const cachedName = readCache<Topic>(`/topics/${topicId}`)?.name?.trim()
      if (cachedName) {
        names[topicId] = cachedName
      } else if (topicId === pendingDiscard.activeTopicId && pendingDiscard.tab.title.trim()) {
        names[topicId] = pendingDiscard.tab.title.trim()
      }
    }
    return names
  }, [pendingDiscard, readCache])

  useEffect(() => {
    if (!pendingDiscard) return
    const missingTopicIds = pendingDiscard.draftTopicIds.filter((topicId) => !cachedTopicNames[topicId])
    if (missingTopicIds.length === 0) return

    let cancelled = false
    void Promise.allSettled(
      missingTopicIds.map(async (topicId) => {
        const topic = await dataApiService.get(`/topics/${topicId}`)
        return [topicId, topic?.name?.trim() ?? ''] as const
      })
    ).then((results) => {
      if (cancelled) return
      const resolved: Record<string, string> = {}
      for (const result of results) {
        if (result.status === 'fulfilled' && result.value[1]) {
          resolved[result.value[0]] = result.value[1]
        }
      }
      if (Object.keys(resolved).length > 0) {
        setFetchedTopicNames((prev) => ({ ...prev, ...resolved }))
      }
    })

    return () => {
      cancelled = true
    }
  }, [cachedTopicNames, pendingDiscard])

  const discardDescription = useMemo(() => {
    if (!pendingDiscard) return undefined
    const names = pendingDiscard.draftTopicIds
      .map((topicId) => cachedTopicNames[topicId] ?? fetchedTopicNames[topicId])
      .filter((name): name is string => Boolean(name))
    if (pendingDiscard.draftTopicIds.length === 1 && names.length === 1) {
      return t('subWindow.discard_drafts_description_single', { topic: names[0] })
    }
    if (pendingDiscard.draftTopicIds.length > 1 && names.length === pendingDiscard.draftTopicIds.length) {
      return t('subWindow.discard_drafts_description_multiple', { topics: names.join(', ') })
    }
    return t('subWindow.discard_drafts_description')
  }, [cachedTopicNames, fetchedTopicNames, pendingDiscard, t])

  const pinLabel = pinned ? t('subWindow.unpin') : t('subWindow.pin')

  return (
    <>
      {pendingDiscard && (
        <DiscardChangesDialog
          description={discardDescription}
          onCancel={() => setPendingDiscard(null)}
          onDiscard={() => {
            attachTab(pendingDiscard.tab)
            setPendingDiscard(null)
          }}
        />
      )}
      <Tooltip placement="bottom" content={pinLabel} delay={400}>
        <NavbarIcon
          aria-label={pinLabel}
          aria-pressed={pinned}
          onClick={handleTogglePin}
          className={cn(pinned && 'text-primary! hover:text-primary!')}>
          <Pin className={pinned ? 'fill-current' : undefined} />
        </NavbarIcon>
      </Tooltip>
      <Tooltip placement="bottom" content={t('subWindow.back_to_main')} delay={400}>
        <NavbarIcon aria-label={t('subWindow.back_to_main')} onClick={handleBackToMain}>
          <BackToMainWindowIcon />
        </NavbarIcon>
      </Tooltip>
    </>
  )
}
