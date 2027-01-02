import type { TFunction } from 'i18next'
import { Sparkle } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import type { GenUiInput } from '@cherrystudio/gen-ui-protocol'
import { HelpTooltip, Switch } from '@cherrystudio/ui'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import { usePreference } from '@data/hooks/usePreference'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { cn } from '@renderer/utils/style'

import { settingsFlatDividerClassName, settingsFlatGroupClassName } from './settingsStyles'

export function GenUiSettings() {
  const { t } = useTranslation()
  const [enabled, setEnabled] = usePreference('chat.gen_ui.enabled')

  return (
    <SettingsContentColumn>
      <SettingsPageHeader title={t('settings.genUi.title')} help={t('settings.genUi.description')} />
      <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
        <SettingRow className="flex-nowrap">
          <div className="min-w-0 flex-1">
            <SettingRowTitle className="flex items-center gap-1.5">
              <span id="gen-ui-enabled-title">{t('settings.genUi.enabled')}</span>
              <span id="gen-ui-enabled-help" className="sr-only">
                {t('settings.genUi.enabledHelp')}
              </span>
              <HelpTooltip content={t('settings.genUi.enabledHelp')} />
            </SettingRowTitle>
          </div>
          <Switch
            checked={enabled}
            aria-labelledby="gen-ui-enabled-title"
            aria-describedby="gen-ui-enabled-help"
            onCheckedChange={(value) => void setEnabled(value)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup
        variant="plain"
        className={settingsFlatGroupClassName}
        role="region"
        aria-label={t('common.preview')}>
        <ConversationPreview />
      </SettingGroup>
    </SettingsContentColumn>
  )
}

/** A short exchange styled like the message list, so the sample UI reads as part of a reply. */
function ConversationPreview() {
  const { t, i18n } = useTranslation()
  const input = useMemo(() => previewInput(t, i18n.language), [t, i18n.language])

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-border p-4 text-sm">
      <div className="flex justify-end">
        <p className="max-w-[85%] rounded-[10px] bg-muted px-4 py-2.5">{t('settings.genUi.preview.prompt')}</p>
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <span
            aria-hidden
            className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <Sparkle className="size-3.5" />
          </span>
          <span className="font-semibold">{t('common.assistant_one')}</span>
        </div>
        <div className="flex flex-col gap-2 pl-9">
          <p>{t('settings.genUi.preview.reply')}</p>
          <GenUiRenderer
            input={input}
            interactive={false}
            onSend={() => {}}
            chartLegendLabel={t('common.chart_legend')}
            chartUnnamedCategoryLabel={t('common.unnamed')}
          />
        </div>
      </div>
    </div>
  )
}

/** Display components only, so nothing in the sample looks disabled. */
function previewInput(t: TFunction, language: string): GenUiInput {
  const number = new Intl.NumberFormat(language)
  const percent = new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 1 })
  return {
    elements: [
      {
        id: 'card',
        type: 'Card',
        props: { title: t('settings.genUi.preview.title') },
        children: ['metrics', 'chart']
      },
      { id: 'metrics', type: 'Grid', props: { columns: 3 }, children: ['total', 'rent', 'flexible'] },
      {
        id: 'total',
        type: 'Metric',
        props: { label: t('settings.genUi.preview.total'), value: number.format(10500) }
      },
      {
        id: 'rent',
        type: 'Metric',
        props: {
          label: t('settings.genUi.preview.rentShare'),
          value: percent.format(5200 / 10500),
          delta: t('settings.genUi.preview.rentAdvice', { limit: percent.format(0.35) }),
          tone: 'warning'
        }
      },
      {
        id: 'flexible',
        type: 'Metric',
        props: { label: t('settings.genUi.preview.flexible'), value: number.format(2400) }
      },
      {
        id: 'chart',
        type: 'Chart',
        props: {
          type: 'pie',
          categories: [
            t('settings.genUi.preview.rent'),
            t('settings.genUi.preview.food'),
            t('settings.genUi.preview.transport'),
            t('settings.genUi.preview.entertainment'),
            t('settings.genUi.preview.shopping')
          ],
          series: [{ name: t('settings.genUi.preview.series'), values: [5200, 2300, 600, 900, 1500] }],
          legendLabel: t('common.chart_legend')
        }
      }
    ]
  }
}
