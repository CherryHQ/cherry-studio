import type { ComponentProps } from 'react'

import { MenuItem } from '@cherrystudio/ui'

import { settingsSubmenuItemClassName, settingsSubmenuItemLabelClassName } from './settingsLayoutStyles'

export type SettingsSubmenuItemProps = Omit<ComponentProps<typeof MenuItem>, 'className' | 'labelClassName'>

export function SettingsSubmenuItem(props: SettingsSubmenuItemProps) {
  return (
    <MenuItem {...props} className={settingsSubmenuItemClassName} labelClassName={settingsSubmenuItemLabelClassName} />
  )
}
