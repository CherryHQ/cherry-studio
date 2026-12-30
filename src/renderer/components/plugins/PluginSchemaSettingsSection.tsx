import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatGroupClassName
} from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingGroup, SettingTitle } from '@renderer/components/SettingsPrimitives'
import type { usePluginSchemaSettings } from '@renderer/hooks/plugins/usePluginSchemaSettings'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { cn } from '@renderer/utils/style'

import { PluginSchemaFieldRow } from './PluginSchemaFieldRow'

interface PluginSchemaSettingsSectionProps {
  readonly id?: string
  readonly form: ReturnType<typeof usePluginSchemaSettings>
  readonly className?: string
  readonly controlClassName?: string
}

export function PluginSchemaSettingsSection({
  id,
  form,
  className = settingsFlatGroupClassName,
  controlClassName = settingsControlClasses.field
}: PluginSchemaSettingsSectionProps) {
  const { pluginId, settings, status, schemaSections, handleSettingEdit, handleSettingChange } = form
  const { t } = usePluginNamespaceTranslation(pluginId)
  const { t: tApp } = useTranslation()
  if (schemaSections.length === 0) return null

  const rowDisabled = form.disabled || status !== 'ready'
  const generation = settings?.generation ?? 0
  const values = settings?.values ?? {}

  return (
    <>
      {schemaSections.map((section, index) => (
        <SettingGroup
          key={section.sectionKey || '__default'}
          id={index === 0 ? id : undefined}
          variant="plain"
          className={cn(className, 'scroll-mt-6')}>
          {section.sectionKey && (
            <>
              <SettingTitle role="heading" aria-level={2}>
                {t(section.sectionKey)}
              </SettingTitle>
              <SettingDivider className={settingsFlatDividerClassName} />
            </>
          )}
          {index === 0 && status === 'failed' && (
            <div role="alert" className="flex items-center justify-between gap-3 py-2 text-sm">
              <span>{tApp('settings.plugins.settingsLoadFailed')}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => void form.reloadSettings()}>
                {tApp('common.retry')}
              </Button>
            </div>
          )}
          {section.fields.map((field) => (
            <div key={field.key}>
              <PluginSchemaFieldRow
                pluginId={pluginId}
                field={field}
                value={Object.hasOwn(values, field.key) ? values[field.key] : undefined}
                generation={generation}
                disabled={rowDisabled}
                controlClassName={controlClassName}
                onEdit={handleSettingEdit}
                onChange={(nextValue) => void handleSettingChange(field.key, nextValue, generation)}
              />
              <SettingDivider className={settingsFlatDividerClassName} />
            </div>
          ))}
          {index === 0 && status === 'loading' && <span className="sr-only">{tApp('common.loading')}</span>}
        </SettingGroup>
      ))}
    </>
  )
}
