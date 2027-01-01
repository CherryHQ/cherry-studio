import { useNavigate } from '@tanstack/react-router'
import { ChevronRight, ShieldCheck } from 'lucide-react'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, WarnTooltip } from '@cherrystudio/ui'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingGroup } from '@renderer/components/SettingsPrimitives'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import type { PluginIconComponent, PluginSettingsContribution } from '@renderer/utils/pluginUi'
import { cn } from '@renderer/utils/style'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import { permissionsTopic } from '@shared/utils/pluginSurfaces'

import { ClickableIconTooltip } from './ClickableIconTooltip'
import { PluginTopicValues } from './PluginTopicValues'

const dividerClassName = cn(settingsFlatDividerClassName, 'my-0')

interface TopicRowProps {
  readonly icon: PluginIconComponent
  readonly name: string
  readonly value?: string
  readonly attention?: string
  readonly onOpen: () => void
}

function TopicRow({ icon: Icon, name, value, attention, onOpen }: TopicRowProps) {
  const nameId = useId()
  const valueId = useId()
  return (
    <div className="group/topic relative flex min-h-11 items-center gap-3 py-1.5 text-sm text-foreground">
      {/* The button covers the row so that the warning can be a control of its own. */}
      <Button
        type="button"
        variant="ghost"
        className="absolute inset-0 h-auto w-full cursor-pointer rounded-none bg-transparent hover:bg-transparent"
        aria-labelledby={nameId}
        aria-describedby={value ? valueId : undefined}
        onClick={onOpen}
      />
      <span aria-hidden className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        <Icon className="lucide-custom size-4.5" strokeWidth={1.75} />
      </span>
      {/* Where both do not fit on one line, the value goes below the name. */}
      <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3">
        <span id={nameId} className="max-w-full truncate">
          {name}
        </span>
        <span className="flex max-w-full items-center gap-1.5">
          {attention && (
            <span className="relative flex">
              <ClickableIconTooltip icon={WarnTooltip} content={attention} />
            </span>
          )}
          {value && (
            <span id={valueId} className="min-w-0 truncate text-[13px] text-muted-foreground">
              {value}
            </span>
          )}
        </span>
      </span>
      <ChevronRight
        aria-hidden
        className="lucide-custom size-4 shrink-0 text-foreground/75 group-hover/topic:text-foreground dark:text-muted-foreground"
      />
    </div>
  )
}

interface PluginTopicRowsProps {
  readonly pluginId: string
  readonly generation: number
  readonly settings: PluginSettingsContribution
  readonly official: PluginCatalogItem['official']
}

export function PluginTopicRows({ pluginId, generation, settings, official }: PluginTopicRowsProps) {
  const { t } = useTranslation()
  const { t: tPlugin } = usePluginNamespaceTranslation(pluginId)
  const navigate = useNavigate()
  const open = (topicId: string) =>
    void navigate({ to: '/app/marketplace/plugins/$pluginId/$topicId', params: { pluginId, topicId } })

  return (
    <>
      <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
        <SettingDivider className={dividerClassName} />
        <PluginTopicValues pluginId={pluginId} generation={generation} source={settings.topicValues}>
          {(values) =>
            settings.topics?.map(({ id, titleKey, icon }) => (
              <div key={id}>
                <TopicRow
                  icon={icon}
                  name={tPlugin(titleKey)}
                  value={values[id]?.label}
                  attention={values[id]?.attention}
                  onOpen={() => open(id)}
                />
                <SettingDivider className={dividerClassName} />
              </div>
            ))
          }
        </PluginTopicValues>
      </SettingGroup>
      {settings.permissionsPage !== false && (
        <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
          <SettingDivider className={dividerClassName} />
          <TopicRow
            icon={ShieldCheck}
            name={t('settings.plugins.permissions')}
            value={permissionsSummary()}
            onOpen={() => open(permissionsTopic)}
          />
          <SettingDivider className={dividerClassName} />
        </SettingGroup>
      )}
    </>
  )

  function permissionsSummary() {
    if (!official) return undefined
    const { hostAccess, denied } = official
    const refused = hostAccess.filter((key) => denied.includes(key)).length
    if (refused) return t('settings.plugins.permissionsDenied', { count: refused })
    return hostAccess.length ? t('settings.plugins.permissionsAllowed', { count: hostAccess.length }) : undefined
  }
}
