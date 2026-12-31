import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, SlidersHorizontal } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SWRConfig } from 'swr'

import { Button, Switch, Tooltip } from '@cherrystudio/ui'
import { useDataChange, useQuery } from '@data/hooks/useDataApi'
import { SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'
import type { AppRouter } from '@renderer/types/router'
import { cn } from '@renderer/utils/style'
import type { RedactionRetentionDays } from '@shared/data/types/redaction'

import { AuditConsoleSection } from './AuditConsoleSection'
import { OverviewHeroCard, type OverviewHeroCardProps } from './OverviewHeroCard'
import { RulesConfigTab } from './RulesConfigTab'

import './redactionAnimations.css'

const redactionRoute = getRouteApi('/settings/redaction')

export function RedactionSettings() {
  // Drop the cache containing rule text and whitelist values when leaving the settings page.
  return (
    <SWRConfig value={{ provider: () => new Map() }}>
      <RedactionSettingsContent />
    </SWRConfig>
  )
}

function RedactionSettingsContent() {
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
  const { enabled, retentionDays } = controller.settings
  const [days, setDays] = useState<RedactionRetentionDays>(retentionDays)

  return (
    <SettingsContentColumn key={configOpen ? 'config' : 'overview'} width="wide" innerClassName="@container/redaction">
      <SettingsPageHeader
        inset={configOpen}
        description={enabled ? t('settings.redaction.description') : t('settings.redaction.overview.inactive_desc')}
        title={
          configOpen ? (
            <>
              <Tooltip content={t('common.back')} asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('common.back')}
                  ref={focusNavigationButton}
                  onClick={() => onConfigChange(false)}>
                  <ArrowLeft className="size-4" />
                </Button>
              </Tooltip>
              {t('settings.redaction.tabs.config')}
            </>
          ) : (
            t('settings.redaction.title')
          )
        }
        action={
          <>
            {!configOpen && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8"
                ref={focusNavigationButton}
                onClick={() => onConfigChange(true)}>
                <SlidersHorizontal />
                {t('settings.redaction.tabs.config')}
              </Button>
            )}
            <div className={cn('flex items-center gap-2.5', !configOpen && 'ml-1 border-l border-border pl-4')}>
              <span
                className={cn(
                  'text-xs font-medium',
                  enabled ? 'text-success-subtle-foreground' : 'text-muted-foreground'
                )}>
                {enabled ? t('settings.redaction.status.active') : t('settings.redaction.status.paused')}
              </span>
              <Switch
                aria-label={t('settings.redaction.master_toggle')}
                checked={enabled}
                onCheckedChange={(checked) => void controller.setEnabled(checked)}
              />
            </div>
          </>
        }
      />
      {configOpen ? (
        <RulesConfigTab controller={controller} />
      ) : (
        // Clearing the logs on the config page can invalidate every cached reporting period.
        <SWRConfig value={{ provider: () => new Map() }}>
          <AuditOverview days={days} onDaysChange={setDays} enabled={enabled} />
        </SWRConfig>
      )}
    </SettingsContentColumn>
  )
}

function AuditOverview({
  days,
  onDaysChange,
  enabled
}: Pick<OverviewHeroCardProps, 'days' | 'onDaysChange' | 'enabled'>) {
  const { data, error, refetch } = useQuery('/redaction/overview', {
    query: { days },
    swrOptions: { keepPreviousData: false, dedupingInterval: 0 }
  })
  useDataChange('/redaction/overview', () => void refetch())
  const overview = error ? undefined : data

  return (
    <div className="flex flex-col gap-6">
      <OverviewHeroCard
        overview={overview}
        days={days}
        onDaysChange={onDaysChange}
        enabled={enabled}
        retryOnError={error ? () => void refetch() : undefined}
      />
      <AuditConsoleSection days={days} overview={overview} enabled={enabled} />
    </div>
  )
}
