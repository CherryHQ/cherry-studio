import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Switch, Tabs, TabsContent, TabsList, TabsTrigger } from '@cherrystudio/ui'
import { useQuery } from '@data/hooks/useDataApi'
import { SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'
import type { RedactionRetentionDays } from '@shared/data/types/redaction'

import { AuditConsoleSection } from './AuditConsoleSection'
import { MechanismDemoCard } from './MechanismDemoCard'
import { OverviewHeroCard } from './OverviewHeroCard'
import { RedactionFlowDiagram } from './RedactionFlowDiagram'
import { RulesConfigTab } from './RulesConfigTab'

type RedactionTab = 'overview' | 'config'

export function RedactionSettings() {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState<RedactionTab>('config')
  const controller = useRedactionSettings(activeTab === 'config')
  const { settings } = controller
  const [overviewDays, setOverviewDays] = useState<RedactionRetentionDays>(settings.retentionDays)

  const { data: overview } = useQuery('/redaction/overview', {
    query: { days: overviewDays }
  })

  return (
    <SettingsContentColumn>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SettingsPageHeader
          title={t('settings.redaction.title')}
          description={t('settings.redaction.description')}
          className="mb-3"
        />
        <div className="flex items-center gap-2 pt-1">
          <Badge variant={settings.enabled ? 'default' : 'secondary'}>
            {settings.enabled ? t('settings.redaction.status.active') : t('settings.redaction.status.paused')}
          </Badge>
          <Switch
            aria-label={t('settings.redaction.master_toggle')}
            checked={settings.enabled}
            onCheckedChange={(checked) => void controller.setEnabled(checked)}
          />
        </div>
      </div>

      <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as RedactionTab)} className="w-full">
        <TabsList className="mb-4">
          <TabsTrigger value="overview">{t('settings.redaction.tabs.overview')}</TabsTrigger>
          <TabsTrigger value="config">{t('settings.redaction.tabs.config')}</TabsTrigger>
        </TabsList>

        <TabsContent value="overview">
          <div className="flex flex-col gap-4">
            <OverviewHeroCard
              overview={overview}
              days={overviewDays}
              onDaysChange={setOverviewDays}
              enabled={settings.enabled}
              onToggleEnabled={(checked) => void controller.setEnabled(checked)}
              flowSlot={<RedactionFlowDiagram edges={overview?.flowEdges ?? []} />}
            />
            <MechanismDemoCard />
            <AuditConsoleSection days={overviewDays} overview={overview} />
          </div>
        </TabsContent>

        <TabsContent value="config">
          <RulesConfigTab controller={controller} />
        </TabsContent>
      </Tabs>
    </SettingsContentColumn>
  )
}
