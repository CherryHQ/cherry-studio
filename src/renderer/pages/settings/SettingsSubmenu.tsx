import type { ComponentProps, ReactNode } from 'react'

import { MenuItem, MenuList, ScrollArea } from '@cherrystudio/ui'

import {
  settingsSubmenuItemClassName,
  settingsSubmenuItemLabelClassName,
  settingsSubmenuListClassName,
  settingsSubmenuScrollClassName
} from './settingsStyles'

export function SettingsSubmenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <nav aria-label={label} className={`flex flex-col ${settingsSubmenuScrollClassName}`}>
      <ScrollArea className="min-h-0 flex-1">
        <MenuList className={settingsSubmenuListClassName}>{children}</MenuList>
      </ScrollArea>
    </nav>
  )
}

type SettingsSubmenuItemProps = Omit<ComponentProps<typeof MenuItem>, 'className' | 'labelClassName'>

export function SettingsSubmenuItem(props: SettingsSubmenuItemProps) {
  return (
    <MenuItem {...props} className={settingsSubmenuItemClassName} labelClassName={settingsSubmenuItemLabelClassName} />
  )
}
