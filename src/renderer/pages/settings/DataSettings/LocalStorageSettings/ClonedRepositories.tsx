import { useTranslation } from 'react-i18next'

import { Badge, Button } from '@cherrystudio/ui'
import { SettingDivider, SettingGroup, SettingRow } from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import type { LocalStorageClonedRepo, LocalStorageOverview } from '@shared/types/localStorage'

import { dataSettingsFirstGroupClassName } from '../dataSettingsStyles'
import { formatBytes } from './storageDisplay'
import {
  bySize,
  InventoryActions,
  InventoryHeader,
  InventoryList,
  type InventoryState,
  StoragePath,
  useInventory
} from './StorageInventory'

const loadRepos = () => ipcApi.request('app.local_storage.list_repos')
const isBusy = (repo: LocalStorageClonedRepo) => repo.inUse || repo.hasActiveCloneLock
const status = (repo: LocalStorageClonedRepo) => (isBusy(repo) ? 'busy' : repo.hasLocalWork ? 'review' : 'unused')

export function ClonedRepositories({
  overview,
  state,
  onChange,
  onBack,
  refreshTick,
  onRelease
}: {
  overview: LocalStorageOverview | null
  state: InventoryState
  onChange: (state: InventoryState) => void
  onBack: () => void
  refreshTick: number
  onRelease: (repo: LocalStorageClonedRepo) => void
}) {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const { snapshot, loading, refresh } = useInventory(loadRepos, refreshTick)
  const query = state.query.trim().toLowerCase()
  const repos = (snapshot?.repos ?? []).filter((repo) =>
    [repo.name, repo.path, repo.displayPath].join(' ').toLowerCase().includes(query)
  )
  const visible = repos
    .filter((repo) => state.filter === 'all' || status(repo) === state.filter)
    .sort(bySize(state.descending))

  const tabs = [
    { id: 'all', label: t('common.all') },
    { id: 'unused', label: t('settings.data.local_storage.repos.unused') },
    { id: 'review', label: t('settings.data.local_storage.filter.pending') },
    { id: 'busy', label: t('settings.data.local_storage.repos.in_use') }
  ].map((tab) => ({
    ...tab,
    count: tab.id === 'all' ? repos.length : repos.filter((repo) => status(repo) === tab.id).length
  }))
  const home = overview?.paths.homePath
  return (
    <>
      <InventoryHeader
        title={t('settings.data.local_storage.repos.title')}
        roots={overview?.paths.repositoryRoots}
        home={home}
        loading={loading}
        refresh={refresh}
        onBack={onBack}
      />
      <SettingGroup
        id="setting-data-local-storage-repos"
        theme={theme}
        variant="plain"
        className={dataSettingsFirstGroupClassName}>
        <SettingDivider className={settingsFlatDividerClassName} />
        <InventoryList
          {...{ state, onChange, loading, refresh, tabs }}
          loaded={!!snapshot}
          partial={snapshot?.completeness === 'partial'}
          matches={visible.length}
          empty={!snapshot?.repos.length ? t('settings.data.local_storage.repos.empty') : undefined}>
          {visible.map((repo) => (
            <div key={repo.path}>
              <SettingRow className="flex-wrap gap-2 py-2">
                <div className="min-w-0 flex-1 basis-48">
                  <div className="flex flex-wrap items-center gap-2">
                    <span title={repo.displayPath} className="min-w-0 max-w-full truncate text-sm font-medium">
                      {repo.displayPath}
                    </span>
                    {isBusy(repo) ? (
                      <Badge variant="secondary">
                        {repo.hasActiveCloneLock
                          ? t('settings.data.local_storage.repos.cloning')
                          : t('settings.data.local_storage.repos.in_use')}
                      </Badge>
                    ) : repo.hasLocalWork ? null : (
                      <Badge variant="outline" className="text-muted-foreground">
                        {t('settings.data.local_storage.repos.unused')}
                      </Badge>
                    )}
                    {repo.hasLocalWork && (
                      <Badge
                        variant="outline"
                        className="border-warning-border bg-warning-subtle text-warning-subtle-foreground">
                        {t('settings.data.local_storage.repos.local_work')}
                      </Badge>
                    )}
                  </div>
                  <StoragePath path={repo.path} home={home} />
                </div>
                <InventoryActions
                  size={formatBytes(repo.sizeBytes, repo.sizeCompleteness, t('settings.data.clear_cache.unavailable'))}
                  path={repo.path}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8"
                    disabled={isBusy(repo) || loading || snapshot?.completeness !== 'complete'}
                    onClick={() => onRelease(repo)}>
                    {repo.hasLocalWork && !isBusy(repo)
                      ? t('settings.data.local_storage.action.review')
                      : t('settings.data.local_storage.action.remove')}
                  </Button>
                </InventoryActions>
              </SettingRow>
              <SettingDivider className={settingsFlatDividerClassName} />
            </div>
          ))}
        </InventoryList>
      </SettingGroup>
    </>
  )
}
