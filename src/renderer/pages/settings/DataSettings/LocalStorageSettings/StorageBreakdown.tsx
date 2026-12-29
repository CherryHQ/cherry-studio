import { useNavigate } from '@tanstack/react-router'
import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Skeleton } from '@cherrystudio/ui'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import type { LocalStorageOverview } from '@shared/types/localStorage'

import { dataSettingsFirstGroupClassName } from '../dataSettingsStyles'
import { formatBytes } from './storageDisplay'
import { InventoryHeader } from './StorageInventory'

const EnvironmentDependencies = lazy(() => import('../../DependenciesSettings/EnvironmentDependencies'))

const ROWS = {
  app_data: [
    ['database', 'settings.data.local_storage.breakdown.database'],
    ['files', 'settings.data.local_storage.breakdown.files'],
    ['other', 'common.other']
  ],
  dependencies: [
    ['toolchain', 'settings.data.local_storage.breakdown.toolchain'],
    ['runtime', 'settings.data.local_storage.breakdown.runtime'],
    ['ovms', 'settings.data.local_storage.breakdown.ovms']
  ]
} satisfies Record<string, [keyof LocalStorageOverview['breakdown'], string][]>

export function StorageBreakdown({
  view,
  overview,
  loading,
  onBack,
  refresh
}: {
  view: keyof typeof ROWS
  overview: LocalStorageOverview | null
  loading: boolean
  onBack: () => void
  refresh: () => void
}) {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const navigate = useNavigate()
  const appData = view === 'app_data'
  const total = overview?.categories.find((category) => category.key === view)
  const metric = (part?: LocalStorageOverview['breakdown']['files']) => {
    if (!part && loading) return <Skeleton className="h-4 w-14" />
    const unavailable = t('settings.data.clear_cache.unavailable')
    return part ? formatBytes(part.bytes, part.completeness, unavailable) : unavailable
  }

  return (
    <>
      <InventoryHeader
        title={t(appData ? 'settings.data.local_storage.overview.app_data' : 'settings.dependencies.title')}
        roots={appData && overview ? [overview.paths.appDataPath] : undefined}
        home={overview?.paths.homePath}
        onBack={onBack}
        loading={loading}
        refresh={refresh}
      />
      <SettingGroup variant="plain" theme={theme} className={dataSettingsFirstGroupClassName}>
        <SettingTitle role="heading" aria-level={2} className="gap-3 pb-2">
          {t('settings.usage.rollup.total')}
          <span className="tabular-nums">{metric(total)}</span>
        </SettingTitle>
        {ROWS[view].map(([key, label]) => (
          <div key={key}>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow className="py-1">
              <SettingRowTitle>{t(label)}</SettingRowTitle>
              <span className="text-[13px] tabular-nums">{metric(overview?.breakdown[key])}</span>
            </SettingRow>
          </div>
        ))}
        <SettingDivider className={settingsFlatDividerClassName} />
        {appData && (
          <div className="flex flex-wrap justify-end gap-2 pt-3">
            {(['data', 'local_backup'] as const).map((panel) => (
              <Button
                size="sm"
                type="button"
                variant="outline"
                key={panel}
                onClick={() => void navigate({ to: '/settings/data', search: { panel } })}>
                {t(panel === 'data' ? 'settings.data.data.title' : 'settings.data.local.title')}
              </Button>
            ))}
          </div>
        )}
      </SettingGroup>
      {!appData && (
        <Suspense fallback={<Skeleton className="mx-4 h-12" />}>
          <EnvironmentDependencies headerMode="toolbar-only" />
        </Suspense>
      )}
    </>
  )
}
