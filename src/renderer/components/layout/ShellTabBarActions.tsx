import { Search } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { CommandTooltip } from '@renderer/components/command'
import GlobalSearchPopup, { preloadGlobalSearchPanel } from '@renderer/components/GlobalSearch/GlobalSearchPopup'
import { getSidebarLayout, UserAvatar } from '@renderer/components/Sidebar'
import { isMac, isWin } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'

import { WindowControls } from '../WindowControls'
import { AppUpdateButton } from './AppUpdateButton'
import { useAccountTrigger, UserAccountMenu } from './UserAccountMenu'

export function TabBarAccountMenu({ align }: { align: 'start' | 'end' }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const { user, renderUserTrigger } = useAccountTrigger('tabs')

  return (
    <UserAccountMenu open={open} onOpenChange={setOpen} align={align}>
      {renderUserTrigger(
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('sidebar.account_menu')}
          className="shell-navigation-item size-8 shrink-0 rounded-full [-webkit-app-region:no-drag]">
          <UserAvatar user={user} className="size-6" />
        </Button>
      )}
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
      <div className={cn('flex items-center gap-1 [-webkit-app-region:no-drag]', isWin ? 'pr-1' : 'pr-2')}>
        {sidebarLayout !== 'full' ? <AppUpdateButton /> : null}
        <CommandTooltip command="app.search" label={t('globalSearch.open')} placement="bottom" delay={800} shortcutOnly>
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
