import { PanelLeft, PanelTop } from 'lucide-react'
import {
  lazy,
  type ReactElement,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import useAvatar from '@renderer/hooks/useAvatar'
import { useCherryCloudSubscribeReminder } from '@renderer/hooks/useCherryCloudPlans'

import { useNotificationCenter } from '../NotificationCenter'
import { getSidebarLayout, normalizeSidebarWidth, type SidebarUser } from '../Sidebar'
import { UserAccountPanel } from '../UserAccountPanel'
import { HelpMenu } from './HelpMenu'

const FeedbackDialog = lazy(() => import('../feedback/FeedbackDialog'))
const logger = loggerService.withContext('UserAccountMenu')

export function useAccountTrigger(mode: 'sidebar' | 'tabs') {
  const { t } = useTranslation()
  const [userName] = usePreference('app.user.name')
  const avatar = useAvatar()
  const hasUnread = useNotificationCenter()?.hasUnread
  const showSubscribeDot = useCherryCloudSubscribeReminder()
  const descriptionId = useId()
  const description = [
    hasUnread && t('notification.center.unread'),
    showSubscribeDot && t('settings.subscription.go_to_subscribe')
  ]
    .filter(Boolean)
    .join(' · ')
  const user: SidebarUser = {
    name: userName || t('chat.user', { defaultValue: t('export.user', { defaultValue: 'User' }) }),
    avatar,
    indicator: description ? (
      <span className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-destructive">
        <span id={descriptionId} className="sr-only" aria-hidden="true">
          {description}
        </span>
      </span>
    ) : undefined
  }
  const renderUserTrigger = (trigger: ReactElement) => (
    <DropdownMenuTrigger
      asChild
      data-notification-anchor="left"
      data-navigation-account={mode}
      data-onboarding-target="prompts-nav"
      aria-describedby={description ? descriptionId : undefined}>
      {trigger}
    </DropdownMenuTrigger>
  )
  return { user, renderUserTrigger }
}

function NavigationModeMenu({ runAfterClose }: { runAfterClose: (action: () => void) => void }) {
  const { t } = useTranslation()
  const [sidebarWidth, setSidebarWidth] = usePersistCache('ui.sidebar.width')
  const [lastVisibleWidth, setLastVisibleWidth] = usePersistCache('ui.sidebar.last_visible_width')
  const mode = getSidebarLayout(sidebarWidth) === 'hidden' ? 'tabs' : 'sidebar'
  const label = t('sidebar.navigation_mode')
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLDivElement>(null)

  return (
    <DropdownMenuSub open={open} onOpenChange={setOpen}>
      <DropdownMenuSubTrigger ref={triggerRef} aria-label={label} className="h-8 min-h-8 gap-2 py-0">
        <PanelLeft className="size-4 !text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        aria-label={label}
        sideOffset={8}
        className="w-48"
        onEscapeKeyDown={(event) => {
          if (!open) return
          event.preventDefault()
          setOpen(false)
          triggerRef.current?.focus()
        }}>
        <DropdownMenuRadioGroup
          value={mode}
          onValueChange={(next) => {
            if (next === mode) return
            runAfterClose(() => {
              if (next === 'tabs') setLastVisibleWidth(normalizeSidebarWidth(sidebarWidth))
              setSidebarWidth(next === 'sidebar' ? lastVisibleWidth : 0)
              requestAnimationFrame(() => {
                document.querySelector<HTMLElement>(`[data-navigation-account="${next}"]`)?.focus()
              })
            })
          }}>
          <DropdownMenuRadioItem value="sidebar">
            <PanelLeft className="size-3.5 text-muted-foreground" aria-hidden />
            {t('sidebar.navigation_mode.sidebar')}
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="tabs">
            <PanelTop className="size-3.5 text-muted-foreground" aria-hidden />
            {t('sidebar.navigation_mode.tabs')}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

export function UserAccountMenu({
  children,
  open,
  onOpenChange,
  side = 'bottom',
  align = 'start'
}: {
  children: ReactNode
  open: boolean
  onOpenChange: (open: boolean) => void
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
}) {
  const { t } = useTranslation()
  const [feedbackDialogMounted, setFeedbackDialogMounted] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const openingNotificationsRef = useRef(false)
  const pendingActionRef = useRef<{ action: () => void | Promise<void>; restoreFocus: boolean } | null>(null)

  const closeMenu = useCallback(() => onOpenChange(false), [onOpenChange])
  useEffect(() => {
    if (!open) return
    window.addEventListener('blur', closeMenu)
    return () => window.removeEventListener('blur', closeMenu)
  }, [closeMenu, open])

  const runAfterClose = (action: () => void | Promise<void>, options?: { restoreFocus?: boolean }) => {
    pendingActionRef.current = { action, restoreFocus: options?.restoreFocus === true }
    closeMenu()
  }

  return (
    <>
      <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
        {children}
        {open && (
          <DropdownMenuContent
            aria-label={t('sidebar.account_menu')}
            align={align}
            side={side}
            sideOffset={8}
            className="w-56"
            onCloseAutoFocus={(event) => {
              if (openingNotificationsRef.current) {
                event.preventDefault()
                openingNotificationsRef.current = false
              }
              const pending = pendingActionRef.current
              if (!pending) return
              pendingActionRef.current = null
              if (!pending.restoreFocus) event.preventDefault()
              void Promise.resolve()
                .then(pending.action)
                .catch((error) => logger.error('Failed to run account menu action', error as Error))
            }}
            onClick={(event) => event.stopPropagation()}>
            <UserAccountPanel
              onRequestClose={closeMenu}
              onNotificationsOpen={() => {
                openingNotificationsRef.current = true
              }}>
              <NavigationModeMenu runAfterClose={runAfterClose} />
              <HelpMenu
                onFeedbackClick={() => {
                  setFeedbackDialogMounted(true)
                  setFeedbackOpen(true)
                }}
                runAfterClose={runAfterClose}
              />
            </UserAccountPanel>
          </DropdownMenuContent>
        )}
      </DropdownMenu>
      {feedbackDialogMounted && (
        <Suspense fallback={null}>
          <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} />
        </Suspense>
      )}
    </>
  )
}
