import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { ArrowLeft } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, Switch } from '@cherrystudio/ui'
import { useQuery } from '@data/hooks/useDataApi'
import { SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'
import { ipcApi } from '@renderer/ipc'
import type { AppRouter } from '@renderer/types/router'
import type { RedactionRetentionDays } from '@shared/data/types/redaction'

import { AuditConsoleSection } from './AuditConsoleSection'
import { OverviewHeroCard } from './OverviewHeroCard'

import './redactionAnimations.css'
import { RedactionFlowDiagram } from './RedactionFlowDiagram'
import { RulesConfigTab } from './RulesConfigTab'

const redactionRoute = getRouteApi('/settings/redaction')

export function RedactionSettings() {
  const navigate = useNavigate()
  const { panel } = redactionRoute.useSearch<AppRouter>()
  const configOpen = panel === 'config'
  const focusDestination = useRef<boolean | null>(null)
  const focusNavigationButton = (button: HTMLButtonElement | null) => {
    if (button && focusDestination.current === configOpen) {
      focusDestination.current = null
      button.focus()
    }
  }
  const onConfigChange = (open: boolean) => {
    focusDestination.current = open
    void navigate({ to: '/settings/redaction', search: open ? { panel: 'config' } : {}, replace: true })
  }
  const { t } = useTranslation()
  const controller = useRedactionSettings(configOpen)
  const { settings } = controller
  const [overviewDays, setOverviewDays] = useState<RedactionRetentionDays>(settings.retentionDays)
  const [livePulseKey, setLivePulseKey] = useState(0)

  const { data: overview } = useQuery('/redaction/overview', {
    query: { days: overviewDays }
  })

  useEffect(() => {
    const unsubscribe = ipcApi.on('redaction.live_event', () => {
      setLivePulseKey((prev) => prev + 1)
    })
    return unsubscribe
  }, [])

  if (configOpen) {
    return (
      <SettingsContentColumn width="form">
        <div className="cherry-redaction-fade-up flex flex-col gap-3">
          <div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 gap-1.5 text-muted-foreground hover:text-foreground"
              ref={focusNavigationButton}
              onClick={() => onConfigChange(false)}>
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
        configButtonRef={focusNavigationButton}
        onOpenConfig={() => onConfigChange(true)}
        flowSlot={
          <RedactionFlowDiagram edges={overview?.flowEdges ?? []} enabled={settings.enabled} pulseKey={livePulseKey} />
        }
      />
      <AuditConsoleSection days={overviewDays} overview={overview} />
    </SettingsContentColumn>
  )
}
