import type { FC } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { MenuItem, MenuList, PageHeader, RowFlex, ScrollArea } from '@cherrystudio/ui'
import { AVAILABLE_CHANNELS, type AvailableChannel } from '@renderer/components/channel/channelTypes'
import {
  settingsSubmenuHeaderClassName,
  settingsSubmenuItemClassName,
  settingsSubmenuItemLabelClassName,
  settingsSubmenuListClassName,
  settingsSubmenuScrollClassName
} from '@renderer/pages/settings/settingsStyles'
import { getChannelTypeIcon } from '@renderer/utils/agentSession'

import ChannelDetail from './ChannelDetail'

const ChannelsSettings: FC = () => {
  const { t } = useTranslation()
  const [selectedType, setSelectedType] = useState<AvailableChannel>(AVAILABLE_CHANNELS[0])

  return (
    <RowFlex className="flex-1">
      <div className={`flex flex-col ${settingsSubmenuScrollClassName}`}>
        <div className={settingsSubmenuHeaderClassName}>
          <PageHeader title={t('settings.channels.title')} className="my-0 w-full" />
        </div>
        <ScrollArea className="min-h-0 flex-1">
          <MenuList className={settingsSubmenuListClassName}>
            {AVAILABLE_CHANNELS.map((ch) => {
              const iconSrc = getChannelTypeIcon(ch.type)
              return (
                <MenuItem
                  key={ch.type}
                  label={t(ch.titleKey)}
                  active={selectedType.type === ch.type}
                  onClick={() => setSelectedType(ch)}
                  icon={
                    iconSrc ? <img src={iconSrc} alt={ch.name} className="h-4 w-4 rounded object-contain" /> : undefined
                  }
                  className={settingsSubmenuItemClassName}
                  labelClassName={settingsSubmenuItemLabelClassName}
                />
              )
            })}
          </MenuList>
        </ScrollArea>
      </div>
      <div className="relative flex-1">
        <ChannelDetail key={selectedType.type} channelDef={selectedType} />
      </div>
    </RowFlex>
  )
}

export default ChannelsSettings
