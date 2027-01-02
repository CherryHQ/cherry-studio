import { Pin } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { getChatDraftCacheKey, readChatDraftPresence } from '@renderer/components/composer/variants/chat/chatDraftCache'
import { DiscardChangesDialog } from '@renderer/components/DiscardChangesDialog'
import { BackToMainWindowIcon } from '@renderer/components/icons/WindowIcons'
import NavbarIcon from '@renderer/components/NavbarIcon'
import { type Tab, useTabs } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { composerDraftService } from '@renderer/services/ComposerDraftService'
import { paintingDraftTransferService } from '@renderer/services/PaintingDraftTransferService'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import { cn } from '@renderer/utils/style'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

const logger = loggerService.withContext('SubWindowControls')

export const SubWindowControls = () => {
  const { t } = useTranslation()
  const { tabs, activeTabId } = useTabs()
  const [pinned, setPinned] = useState(false)
  const [pendingTab, setPendingTab] = useState<Tab | null>(null)

  const handleTogglePin = async () => {
    const next = !pinned
    const ok = await ipcApi.request('window.sub.set_always_on_top', next)
    if (ok) setPinned(next)
  }

  const attachTab = (tab: Tab) => {
    void paintingDraftTransferService
      .snapshot(tab)
      .then((transfer) => ipcApi.request('tab.attach', transfer))
      .catch((err) => {
        logger.error('Back to main window failed', err as Error)
      })
  }

  const handleBackToMain = () => {
    const tab = tabs.find((tabItem) => tabItem.id === activeTabId) ?? tabs[0]
    if (!tab) return
    const route = tab.type === 'route' ? parseAppRouteUrl(tab.url) : null
    const topicId =
      route?.pathname === CONVERSATION_ROUTES.assistant.path
        ? route.searchParams.get(CONVERSATION_ROUTES.assistant.keyParam)
        : null
    if (topicId && (readChatDraftPresence(topicId) || composerDraftService.hasEdit(getChatDraftCacheKey(topicId)))) {
      setPendingTab(tab)
      return
    }
    attachTab(tab)
  }

  const pinLabel = pinned ? t('subWindow.unpin') : t('subWindow.pin')

  return (
    <>
      {pendingTab && (
        <DiscardChangesDialog
          onCancel={() => setPendingTab(null)}
          onDiscard={() => {
            attachTab(pendingTab)
            setPendingTab(null)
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
