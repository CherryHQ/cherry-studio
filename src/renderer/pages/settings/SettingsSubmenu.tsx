import type { ReactNode } from 'react'

import { MenuList, ScrollArea } from '@cherrystudio/ui'

import { settingsSubmenuListClassName, settingsSubmenuScrollClassName } from './settingsStyles'

export { SettingsSubmenuItem, type SettingsSubmenuItemProps } from '@renderer/components/SettingsSubmenuItem'

export function SettingsSubmenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <nav aria-label={label} className={`flex flex-col ${settingsSubmenuScrollClassName}`}>
      <ScrollArea className="min-h-0 flex-1">
        <MenuList className={settingsSubmenuListClassName}>{children}</MenuList>
      </ScrollArea>
    </nav>
  )
}
