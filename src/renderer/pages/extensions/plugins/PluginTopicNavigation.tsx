import { useNavigate } from '@tanstack/react-router'
import { ArrowLeft, ShieldCheck } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { MenuDivider, MenuList, WarnTooltip } from '@cherrystudio/ui'
import { settingsSubmenuListClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingsSubmenuItem } from '@renderer/components/SettingsSubmenuItem'
import {
  uiPluginRegistry,
  usePluginNamespaceTranslation,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import type { PluginSettingsContribution, PluginSettingsTopic } from '@renderer/utils/pluginUi'
import { cn } from '@renderer/utils/style'
import { permissionsTopic } from '@shared/utils/pluginSurfaces'

import { ClickableIconTooltip } from './ClickableIconTooltip'
import { PluginTopicValues } from './PluginTopicValues'

// Hover and selected share one fill elsewhere. Neighbouring topics need to stay apart while one is hovered.
const hoverClassName =
  '[--resource-list-row-hover:color-mix(in_oklch,var(--resource-list-row-selected)_50%,transparent)]'

interface TopicMenu {
  readonly title: string
  readonly topics: readonly (Pick<PluginSettingsTopic, 'id' | 'icon'> & { readonly name: string })[]
  readonly values: PluginSettingsContribution['topicValues']
  readonly permissions: boolean
}

interface Props {
  readonly pluginId: string
  readonly topicId: string
  /** Shown for a plugin without topics. */
  readonly fallback: ReactNode
}

/** Replaces the extension menu while a topic or the Permissions page of a plugin is open. */
export function PluginTopicNavigation({ pluginId, topicId, fallback }: Props) {
  const { t } = useTranslation()
  const { t: tPlugin } = usePluginNamespaceTranslation(pluginId)
  const navigate = useNavigate()
  useUiPluginRegistrySnapshot(uiPluginRegistry)
  const { generation } = uiPluginRegistry.getBarrier(pluginId)
  const contribution = uiPluginRegistry.getSettingsPage(pluginId)?.contribution
  const topics = contribution?.topics
  const current = useMemo<TopicMenu | undefined>(
    () =>
      topics && {
        title: tPlugin(contribution.titleKey),
        topics: topics.map(({ id, titleKey, icon }) => ({ id, name: tPlugin(titleKey), icon })),
        values: contribution.topicValues,
        permissions: contribution.permissionsPage !== false
      },
    [contribution, topics, tPlugin]
  )
  // A restarting plugin withdraws its topics and their names for a moment, and the menu must not jump.
  const [previous, setPrevious] = useState(current)
  if (current && current !== previous) setPrevious(current)
  const menu = current ?? previous
  if (!menu) return fallback

  const open = (id: string) =>
    void navigate({ to: '/app/marketplace/plugins/$pluginId/$topicId', params: { pluginId, topicId: id } })

  return (
    <MenuList className={cn(settingsSubmenuListClassName, hoverClassName)}>
      <SettingsSubmenuItem
        icon={<ArrowLeft />}
        label={menu.title}
        aria-label={t('settings.plugins.backTo', { name: menu.title })}
        onClick={() => void navigate({ to: '/app/marketplace/plugins/$pluginId', params: { pluginId } })}
      />
      <PluginTopicValues pluginId={pluginId} generation={generation} source={menu.values}>
        {(values) =>
          menu.topics.map(({ id, name, icon: Icon }) => {
            const attention = values[id]?.attention
            return (
              <div key={id} className="relative">
                <SettingsSubmenuItem
                  icon={<Icon />}
                  label={name}
                  active={id === topicId}
                  aria-current={id === topicId ? 'page' : undefined}
                  suffix={attention && <span className="-ml-1 w-2.5" />}
                  onClick={() => open(id)}
                />
                {attention && (
                  <span className="absolute inset-y-0 right-1.5 flex items-center">
                    <ClickableIconTooltip icon={WarnTooltip} content={attention} />
                  </span>
                )}
              </div>
            )
          })
        }
      </PluginTopicValues>
      {menu.permissions && (
        <>
          <MenuDivider />
          <SettingsSubmenuItem
            icon={<ShieldCheck />}
            label={t('settings.plugins.permissions')}
            active={topicId === permissionsTopic}
            aria-current={topicId === permissionsTopic ? 'page' : undefined}
            onClick={() => open(permissionsTopic)}
          />
        </>
      )}
    </MenuList>
  )
}
