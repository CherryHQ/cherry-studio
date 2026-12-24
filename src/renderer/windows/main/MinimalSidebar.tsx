import { Plus } from 'lucide-react'
import { lazy, Suspense, type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ConversationSidebarToggleButton } from '@renderer/components/chat/shell/ConversationSidebarToggleButton'
import { AppUpdateButton } from '@renderer/components/layout/AppUpdateButton'
import { HelpMenu } from '@renderer/components/layout/HelpMenu'
import NavbarIcon from '@renderer/components/NavbarIcon'
import { UserAvatar } from '@renderer/components/Sidebar'
import { UserAccountPanel } from '@renderer/components/UserAccountPanel'
import useAvatar from '@renderer/hooks/useAvatar'
import {
  useLeadingWindowControlsOverlay,
  useMacWindowControlsWidth
} from '@renderer/hooks/useLeadingWindowControlsOverlay'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'
import { useNativeFullscreen } from '@renderer/hooks/useNativeFullscreen'
import { isMac, isWin } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'

const logger = loggerService.withContext('MinimalSidebar')
const FeedbackDialog = lazy(() => import('@renderer/components/feedback/FeedbackDialog'))

export function MinimalSidebarToggle({
  sidebarOpen,
  onSidebarToggle
}: {
  sidebarOpen: boolean
  onSidebarToggle?: () => void
}) {
  const fullscreen = useNativeFullscreen()
  const hasLeadingWindowControls = useLeadingWindowControlsOverlay()
  const controlsWidth = useMacWindowControlsWidth()
  return (
    <div
      className={cn(
        'absolute top-7 left-2 z-20 -translate-y-1/2 [-webkit-app-region:no-drag]',
        (isWin || (isMac && !fullscreen)) && 'top-[calc(env(titlebar-area-height,var(--app-top-chrome-height))/2)]'
      )}
      style={
        fullscreen
          ? undefined
          : isMac
            ? { left: `max(80px, ${controlsWidth})` }
            : hasLeadingWindowControls
              ? { left: `calc(${controlsWidth} + 8px)` }
              : undefined
      }>
      <ConversationSidebarToggleButton
        className="text-foreground"
        sidebarOpen={sidebarOpen}
        onSidebarToggle={onSidebarToggle}
        tooltipPlacement="bottom"
      />
    </div>
  )
}

export function MinimalSidebarHeader({
  children,
  onAddAgent
}: {
  children: ReactNode
  onAddAgent?: () => void | Promise<void>
}) {
  const { t } = useTranslation()
  const fullscreen = useNativeFullscreen()
  const hasLeadingWindowControls = useLeadingWindowControlsOverlay()
  return (
    <div
      className={cn(
        'flex h-14 shrink-0 items-center px-3 [-webkit-app-region:drag]',
        isMac && !fullscreen && 'pl-[max(80px,env(titlebar-area-x))]',
        (isWin || (isMac && !fullscreen)) && 'h-[env(titlebar-area-height,var(--app-top-chrome-height))]',
        hasLeadingWindowControls && !fullscreen && 'h-22 items-end pb-1'
      )}>
      <div className="size-[30px] shrink-0 [-webkit-app-region:no-drag]" />
      <div className="flex-1" />
      <div className="flex shrink-0 items-center gap-0.5 [--muted-foreground:var(--foreground)] [-webkit-app-region:no-drag]">
        {onAddAgent && (
          <Tooltip content={t('agent.add.title')} placement="bottom" delay={800}>
            <NavbarIcon tone="conversation" aria-label={t('agent.add.title')} onClick={() => void onAddAgent()}>
              <Plus strokeWidth={1.5} />
            </NavbarIcon>
          </Tooltip>
        )}
        {children}
      </div>
    </div>
  )
}

export function MinimalSidebarFooter() {
  const minimalMode = useMinimalMode()
  const [userOpen, setUserOpen] = useState(false)
  const openingNotificationsRef = useRef(false)
  const pendingActionRef = useRef<{ action: () => void | Promise<void>; restoreFocus?: boolean } | null>(null)
  const [feedbackDialogMounted, setFeedbackDialogMounted] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const { t } = useTranslation()
  const avatar = useAvatar()
  const [userName] = usePreference('app.user.name')
  const name = userName || t('chat.user')
  return (
    <>
      {minimalMode?.enabled && (
        <div className="flex shrink-0 items-center gap-0.5 px-3 py-3">
          <DropdownMenu open={userOpen} onOpenChange={setUserOpen}>
            <DropdownMenuTrigger asChild data-notification-anchor="left">
              <Button variant="ghost" size="lg" className="min-w-0 flex-1 justify-start gap-2 px-2" aria-label={name}>
                <UserAvatar user={{ name, avatar }} className="size-6 shrink-0" />
                <span className="truncate text-sm">{name}</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              aria-label={t('sidebar.account_menu')}
              side="top"
              sideOffset={8}
              align="start"
              className="w-56"
              onCloseAutoFocus={(event) => {
                if (openingNotificationsRef.current) {
                  openingNotificationsRef.current = false
                  event.preventDefault()
                }
                const pending = pendingActionRef.current
                if (!pending) return
                pendingActionRef.current = null
                if (!pending.restoreFocus) event.preventDefault()
                void Promise.resolve()
                  .then(pending.action)
                  .catch((error) => logger.error('Failed to run account menu action', error as Error))
              }}>
              <UserAccountPanel
                onRequestClose={() => setUserOpen(false)}
                onNotificationsOpen={() => {
                  openingNotificationsRef.current = true
                }}>
                <HelpMenu
                  runAfterClose={(action, options) => {
                    pendingActionRef.current = { action, restoreFocus: options?.restoreFocus }
                    setUserOpen(false)
                  }}
                  onFeedbackClick={() => {
                    setFeedbackDialogMounted(true)
                    setFeedbackOpen(true)
                  }}
                />
              </UserAccountPanel>
            </DropdownMenuContent>
          </DropdownMenu>
          <AppUpdateButton className="size-[30px] rounded-md [&_svg]:size-4" placement="top" />
        </div>
      )}
      {feedbackDialogMounted && (
        <Suspense fallback={null}>
          <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} />
        </Suspense>
      )}
    </>
  )
}
