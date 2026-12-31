import { Pin } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import {
  getAgentDraftCacheKey,
  readAgentDraftPresence
} from '@renderer/components/composer/variants/agent/agentDraftCache'
import { DiscardChangesDialog } from '@renderer/components/DiscardChangesDialog'
import { BackToMainWindowIcon } from '@renderer/components/icons/WindowIcons'
import NavbarIcon from '@renderer/components/NavbarIcon'
import { type Tab, useTabs } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { composerDraftService } from '@renderer/services/ComposerDraftService'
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
    ipcApi.request('tab.attach', tab).catch((err) => {
      logger.error('Back to main window failed', err as Error)
    })
  }

  const handleBackToMain = () => {
    const tab = tabs.find((tabItem) => tabItem.id === activeTabId) ?? tabs[0]
    if (!tab) return
    const route = tab.type === 'route' ? parseAppRouteUrl(tab.url) : null
    const sessionId =
      route?.pathname === CONVERSATION_ROUTES.agent.path
        ? route.searchParams.get(CONVERSATION_ROUTES.agent.keyParam)
        : null
    if (
      sessionId &&
      (readAgentDraftPresence(sessionId) || composerDraftService.hasEdit(getAgentDraftCacheKey(sessionId)))
    ) {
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
