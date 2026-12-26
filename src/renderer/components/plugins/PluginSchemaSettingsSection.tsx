import { useTranslation } from 'react-i18next'

import type { SettingsFieldSchema } from '@cherrystudio/plugin-sdk/ui'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatGroupClassName
} from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingGroup, SettingTitle } from '@renderer/components/SettingsPrimitives'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { cn } from '@renderer/utils/style'

import { PluginSchemaFieldRow } from './PluginSchemaFieldRow'
import { usePluginSchemaSettings } from './usePluginSchemaSettings'

export interface PluginSchemaSettingsSectionProps {
  readonly id?: string
  readonly pluginId: string
  readonly titleKey?: string
  readonly schema: readonly SettingsFieldSchema[]
  readonly disabled?: boolean
  readonly onSettingSaved?: (key: string, value: unknown) => void
  readonly onStorageCleared?: () => void
}

export function PluginSchemaSettingsSection({
  id,
  pluginId,
  titleKey,
  schema,
  disabled,
  onSettingSaved,
  onStorageCleared
}: PluginSchemaSettingsSectionProps) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  const { t: tApp } = useTranslation()
  const { settings, settingsReady, schemaSections, handleSettingEdit, handleSettingChange } = usePluginSchemaSettings({
    pluginId,
    schema,
    defaultSectionKey: titleKey ?? '',
    disabled,
    onSettingSaved,
    onStorageCleared
  })

  if (schemaSections.length === 0) return null

  const rowDisabled = Boolean(disabled) || !settingsReady
  const generation = settings?.generation ?? 0
  const values = settings?.values ?? {}

  return (
    <>
      {schemaSections.map((section, index) => (
        <SettingGroup
          key={section.sectionKey || '__default'}
          id={index === 0 ? id : undefined}
          variant="plain"
          className={cn(settingsFlatGroupClassName, 'scroll-mt-6')}>
          {section.sectionKey && (
            <SettingTitle role="heading" aria-level={2}>
              {t(section.sectionKey)}
            </SettingTitle>
          )}
          <SettingDivider className={settingsFlatDividerClassName} />
          {section.fields.map((field) => (
            <div key={field.key}>
              <PluginSchemaFieldRow
                pluginId={pluginId}
                field={field}
                value={Object.hasOwn(values, field.key) ? values[field.key] : undefined}
                generation={generation}
                disabled={rowDisabled}
                controlClassName={settingsControlClasses.text}
                onEdit={handleSettingEdit}
                onChange={(nextValue) => void handleSettingChange(field.key, nextValue, generation)}
              />
              <SettingDivider className={settingsFlatDividerClassName} />
            </div>
          ))}
          {index === 0 && !settings && <span className="sr-only">{tApp('common.loading')}</span>}
        </SettingGroup>
      ))}
    </>
  )
}
