import { ArrowUpRight } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { SettingsFieldControl, SettingsFieldSchema, SettingsHostEntry } from '@cherrystudio/plugin-sdk'
import { Button, InfoTooltip, Slider } from '@cherrystudio/ui'
import { SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'

import { ClickableIconTooltip } from './ClickableIconTooltip'

interface LabelProps {
  readonly pluginId: string
  readonly entry: Pick<SettingsFieldSchema, 'labelKey' | 'descriptionKey' | 'descriptionStyle'>
}

/** The name of a setting, with its explanation below it or behind an info icon. */
export function PluginSettingLabel({ pluginId, entry }: LabelProps) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  const description = entry.descriptionKey && t(entry.descriptionKey)
  const inTooltip = entry.descriptionStyle === 'tooltip'
  return (
    <div className="min-w-0 flex-1">
      <SettingRowTitle>
        {t(entry.labelKey)}
        {description && inTooltip && <ClickableIconTooltip icon={InfoTooltip} content={description} />}
      </SettingRowTitle>
      {description && !inTooltip && <p className="mt-0.5 text-xs leading-4 text-muted-foreground">{description}</p>}
    </div>
  )
}

interface SliderProps {
  readonly control: Extract<SettingsFieldControl, { kind: 'slider' }>
  readonly label: string
  readonly value: number
  readonly disabled?: boolean
  readonly onChange: (value: number) => void
}

/** Follows the pointer and saves once, on release. */
export function PluginSlider({ control: { min, max, step }, label, value, disabled, onChange }: SliderProps) {
  // Any new saved value ends the draft, including a reset while the thumb rests where it started.
  const [draft, setDraft] = useState<{ readonly saved: number; readonly next: number }>()
  const shown = draft?.saved === value ? draft.next : value
  return (
    <div className="flex w-40 max-w-full shrink-0 items-center gap-3 @lg/settings:w-60">
      <Slider
        className="min-w-0 flex-1"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={[shown]}
        getThumbAriaLabel={() => label}
        onValueChange={([next]) => setDraft({ saved: value, next })}
        onValueCommit={([next]) => {
          setDraft(undefined)
          if (next !== value) onChange(next)
        }}
      />
      <span className="min-w-8 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{shown}</span>
    </div>
  )
}

const settingsPages = {
  'local-models': { path: '/settings/local-models', titleKey: 'settings.dependencies.localModels.title' },
  providers: { path: '/settings/provider', titleKey: 'settings.provider.title' }
} as const

interface HostRowProps {
  readonly pluginId: string
  readonly entry: SettingsHostEntry
}

/** A row whose value Cherry holds. Another kind of control gets a variant in the declaration and a branch here. */
export function PluginHostRow({ pluginId, entry }: HostRowProps) {
  const { t } = useTranslation()
  const { path, titleKey } = settingsPages[entry.control.page]
  return (
    <SettingRow>
      <PluginSettingLabel pluginId={pluginId} entry={entry} />
      <Button variant="outline" size="sm" className="ml-auto" onClick={() => openSettingsTab(path)}>
        {t(titleKey)}
        <ArrowUpRight aria-hidden className="size-3.5" />
      </Button>
    </SettingRow>
  )
}
