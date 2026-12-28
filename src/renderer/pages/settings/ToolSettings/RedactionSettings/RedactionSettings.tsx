import { ArrowLeft } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, Switch } from '@cherrystudio/ui'
import { useQuery } from '@data/hooks/useDataApi'
import { SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'
import type { RedactionRetentionDays } from '@shared/data/types/redaction'

import { AuditConsoleSection } from './AuditConsoleSection'
import { OverviewHeroCard } from './OverviewHeroCard'
import { RedactionFlowDiagram } from './RedactionFlowDiagram'
import { RulesConfigTab } from './RulesConfigTab'

type RedactionView = 'overview' | 'config'

export function RedactionSettings() {
  const { t } = useTranslation()
  const [activeView, setActiveView] = useState<RedactionView>('overview')
  const controller = useRedactionSettings(activeView === 'config')
  const { settings } = controller
  const [overviewDays, setOverviewDays] = useState<RedactionRetentionDays>(settings.retentionDays)

  const { data: overview } = useQuery('/redaction/overview', {
    query: { days: overviewDays }
  })

  if (activeView === 'config') {
    return (
      <SettingsContentColumn width="form">
        <div className="flex flex-col gap-3">
          <div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 gap-1.5 text-muted-foreground hover:text-foreground"
              onClick={() => setActiveView('overview')}>
              <ArrowLeft className="size-4" />
              {t('common.back')}
            </Button>
          </div>
          <SettingsPageHeader
            className="mb-4 pl-0"
            title={t('settings.redaction.tabs.config')}
            description={t('settings.redaction.description')}
            action={
              <div className="flex items-center gap-2">
                <Badge variant={settings.enabled ? 'info' : 'secondary'}>
                  {settings.enabled ? t('settings.redaction.status.active') : t('settings.redaction.status.paused')}
                </Badge>
                <Switch
                  aria-label={t('settings.redaction.master_toggle')}
                  checked={settings.enabled}
                  onCheckedChange={(checked) => void controller.setEnabled(checked)}
                />
              </div>
            }
          />
          <RulesConfigTab controller={controller} />
        </div>
      </SettingsContentColumn>
    )
  }

  return (
    <SettingsContentColumn width="wide" innerClassName="flex flex-col gap-6">
      <OverviewHeroCard
        overview={overview}
        days={overviewDays}
        onDaysChange={setOverviewDays}
        enabled={settings.enabled}
        onToggleEnabled={(checked) => void controller.setEnabled(checked)}
        onOpenConfig={() => setActiveView('config')}
        flowSlot={<RedactionFlowDiagram edges={overview?.flowEdges ?? []} />}
      />
      <AuditConsoleSection days={overviewDays} overview={overview} />
    </SettingsContentColumn>
  )
}
