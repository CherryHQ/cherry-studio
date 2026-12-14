import { CircleArrowUp, Search } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, DropdownMenuTrigger, Tooltip } from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { CommandTooltip } from '@renderer/components/command'
import GlobalSearchPopup, { preloadGlobalSearchPanel } from '@renderer/components/GlobalSearch/GlobalSearchPopup'
import { getSidebarLayout, UserAvatar } from '@renderer/components/Sidebar'
import { useAppUpdateState } from '@renderer/hooks/useAppUpdateState'
import useAvatar from '@renderer/hooks/useAvatar'
import { isMac } from '@renderer/utils/platform'

import { WindowControls } from '../WindowControls'
import { UserAccountMenu } from './UserAccountMenu'

const logger = loggerService.withContext('ShellTabBarActions')

export function AppUpdateButton({ placement = 'bottom' }: { placement?: 'top' | 'right' | 'bottom' | 'left' }) {
  const { t } = useTranslation()
  const { appUpdateState } = useAppUpdateState()
  const hasUpdateAction = Boolean(appUpdateState.available && appUpdateState.downloaded && appUpdateState.info)

  if (!hasUpdateAction) return null

  const handleUpdateClick = () => {
    const releaseInfo = appUpdateState.info
    if (!releaseInfo) return

    void import('@renderer/components/UpdateDialogPopup')
      .then(({ default: UpdateDialogPopup }) => UpdateDialogPopup.show({ releaseInfo }))
      .catch((error) => logger.error('Failed to open update dialog', error as Error))
  }

  const updateLabel = appUpdateState.info
    ? t('settings.about.updateAvailable', { version: appUpdateState.info.version })
    : t('button.update_available')

  return (
    <Tooltip content={updateLabel} placement={placement} delay={800}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={updateLabel}
        onClick={handleUpdateClick}
        className="flex size-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-accent">
        <CircleArrowUp className="lucide-custom size-[18px] text-success" strokeWidth={1.8} />
      </Button>
    </Tooltip>
  )
}

export function TabBarAccountMenu({ align }: { align: 'start' | 'end' }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [userName] = usePreference('app.user.name')
  const avatar = useAvatar()

  return (
    <UserAccountMenu open={open} onOpenChange={setOpen} align={align}>
      <DropdownMenuTrigger asChild data-notification-anchor="left" data-navigation-account="tabs">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('sidebar.account_menu')}
          className="shell-navigation-item size-8 shrink-0 rounded-full [-webkit-app-region:no-drag]">
          <UserAvatar user={{ name: userName || t('settings.profile.title'), avatar }} className="size-6" />
        </Button>
      </DropdownMenuTrigger>
    </UserAccountMenu>
  )
}

export function ShellTabBarActions() {
  const { t } = useTranslation()
  const [sidebarWidth] = usePersistCache('ui.sidebar.width')
  const sidebarLayout = getSidebarLayout(sidebarWidth)

  const handleSearchClick = () => {
    void GlobalSearchPopup.show()
  }

  return (
    <div className="flex h-full shrink-0 items-stretch">
      <div className="flex items-center gap-1 pr-2 [-webkit-app-region:no-drag]">
        {sidebarLayout !== 'full' ? <AppUpdateButton /> : null}
        <CommandTooltip command="app.search" label={t('globalSearch.open')} placement="bottom" delay={800}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('globalSearch.open')}
            onClick={handleSearchClick}
            onPointerEnter={preloadGlobalSearchPanel}
            onFocus={preloadGlobalSearchPanel}
            className="flex h-8 w-8 items-center justify-center rounded-[8px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
            <Search size={16} strokeWidth={1.8} />
          </Button>
        </CommandTooltip>
        {isMac && sidebarLayout === 'hidden' && <TabBarAccountMenu align="end" />}
      </div>

      <WindowControls />
    </div>
  )
}
