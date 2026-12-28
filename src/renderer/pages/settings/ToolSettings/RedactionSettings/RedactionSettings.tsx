import { ShieldCheck, ShieldOff } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, Switch, Tabs, TabsContent, TabsList, TabsTrigger } from '@cherrystudio/ui'
import { useQuery } from '@data/hooks/useDataApi'
import { SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'

import { RulesConfigTab } from './RulesConfigTab'

type RedactionTab = 'overview' | 'config'

export function RedactionSettings() {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState<RedactionTab>('config')
  const controller = useRedactionSettings(activeTab === 'config')
  const { settings } = controller

  const { data: overview } = useQuery('/redaction/overview', {
    query: { days: settings.retentionDays }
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
          <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5">
            <div className="flex items-center gap-3">
              {settings.enabled ? (
                <ShieldCheck className="size-6 text-primary" />
              ) : (
                <ShieldOff className="size-6 text-muted-foreground" />
              )}
              <div className="flex flex-col gap-0.5">
                <h3 className="text-sm font-medium">
                  {settings.enabled
                    ? t('settings.redaction.overview.active_title')
                    : t('settings.redaction.overview.inactive_title')}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {settings.enabled
                    ? t('settings.redaction.overview.active_desc')
                    : t('settings.redaction.overview.inactive_desc')}
                </p>
              </div>
            </div>

            {overview && (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-lg border border-border/70 p-3">
                  <div className="text-xl font-semibold tabular-nums">{overview.redactedCount}</div>
                  <div className="text-xs text-muted-foreground">{t('settings.redaction.overview.stat_redacted')}</div>
                </div>
                <div className="rounded-lg border border-border/70 p-3">
                  <div className="text-xl font-semibold tabular-nums">{overview.distinctValueCount}</div>
                  <div className="text-xs text-muted-foreground">{t('settings.redaction.overview.stat_distinct')}</div>
                </div>
                <div className="rounded-lg border border-border/70 p-3">
                  <div className="text-xl font-semibold tabular-nums">{overview.checkedRequestCount}</div>
                  <div className="text-xs text-muted-foreground">{t('settings.redaction.overview.stat_requests')}</div>
                </div>
                <div className="rounded-lg border border-border/70 p-3">
                  <div className="text-xl font-semibold tabular-nums">{overview.restoredCount}</div>
                  <div className="text-xs text-muted-foreground">{t('settings.redaction.overview.stat_restored')}</div>
                </div>
              </div>
            )}

            {!settings.enabled && (
              <div>
                <Button size="sm" onClick={() => void controller.setEnabled(true)}>
                  {t('settings.redaction.overview.enable_cta')}
                </Button>
              </div>
            )}
          </div>
        </TabsContent>

        <TabsContent value="config">
          <RulesConfigTab controller={controller} />
        </TabsContent>
      </Tabs>
    </SettingsContentColumn>
  )
}
