import { ArrowDownWideNarrow, ArrowLeft, ArrowUpNarrowWide, Copy, FolderOpen, RefreshCw } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, EmptyState, SearchInput, Skeleton, ToggleGroup, ToggleGroupItem, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { SettingDivider, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

import { handleOpenPath, shortenHome } from './storageDisplay'

const logger = loggerService.withContext('StorageInventory')

export const initialInventory = { query: '', filter: 'all', descending: true }
export type InventoryState = typeof initialInventory

export function useInventory<T>(load: () => Promise<T>, tick: number) {
  const [snapshot, setSnapshot] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let current = true
    setLoading(true)
    void load()
      .then(
        (result) => {
          if (current) setSnapshot(result)
        },
        (error) => {
          if (!current) return
          logger.warn('Could not inspect storage inventory', error)
          setSnapshot(null)
        }
      )
      .finally(() => {
        if (current) setLoading(false)
      })
    return () => {
      current = false
    }
  }, [load, tick, retry])
  return { snapshot, loading, refresh: () => setRetry((n) => n + 1) }
}

export function bySize(descending: boolean) {
  return (a: { sizeBytes: number | null }, b: { sizeBytes: number | null }) => {
    if (a.sizeBytes === null) return b.sizeBytes === null ? 0 : 1
    if (b.sizeBytes === null) return -1
    return descending ? b.sizeBytes - a.sizeBytes : a.sizeBytes - b.sizeBytes
  }
}

export function StoragePath({ path, home, missing }: { path: string; home?: string; missing?: boolean }) {
  const { t } = useTranslation()
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path)
      toast.success(t('settings.data.local_storage.toast.path_copied'))
    } catch {
      toast.error(t('settings.data.local_storage.toast.action_failed'))
    }
  }
  const label = t('settings.data.local_storage.action.copy_path')
  return (
    <div className="flex min-w-0 max-w-full items-center gap-1">
      <button
        type="button"
        disabled={missing}
        onClick={() => handleOpenPath(path)}
        title={path}
        className="min-w-0 truncate rounded-sm font-mono text-xs text-muted-foreground enabled:cursor-pointer enabled:hover:text-foreground">
        {shortenHome(path, home)}
      </button>
      <Tooltip content={label} asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-6 shrink-0 text-muted-foreground"
          aria-label={label}
          onClick={() => void copy()}>
          <Copy className="size-3.5" />
        </Button>
      </Tooltip>
    </div>
  )
}

export function StorageBack({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="mb-2 px-4">
      <Button
        variant="ghost"
        size="sm"
        className="-ml-2 h-7 gap-1 text-muted-foreground"
        aria-label={t('common.back')}
        onClick={onBack}>
        <ArrowLeft className="size-3.5" />
        {t('settings.data.local_storage.title')}
      </Button>
    </div>
  )
}

export function InventoryHeader({
  title,
  roots,
  home,
  onBack,
  loading,
  refresh
}: {
  title: string
  roots?: string[]
  home?: string
  onBack: () => void
  loading: boolean
  refresh: () => void
}) {
  const { t } = useTranslation()
  const label = t('settings.data.local_storage.action.refresh')
  return (
    <>
      <StorageBack onBack={onBack} />
      <SettingsPageHeader
        title={
          <>
            {title}
            <Tooltip content={label} asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-7 text-muted-foreground"
                aria-label={label}
                onClick={refresh}
                disabled={loading}>
                <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
              </Button>
            </Tooltip>
          </>
        }
        action={
          roots?.length ? (
            <div className="flex min-w-0 flex-col items-end gap-1">
              {roots.map((root) => (
                <StoragePath key={root} path={root} home={home} />
              ))}
            </div>
          ) : undefined
        }
      />
    </>
  )
}

export function InventoryList({
  state,
  onChange,
  loading,
  loaded,
  partial,
  refresh,
  empty,
  description,
  tabs,
  matches,
  action,
  children
}: {
  state: InventoryState
  onChange: (state: InventoryState) => void
  loading: boolean
  loaded: boolean
  partial: boolean
  refresh: () => void
  empty?: string
  description?: string
  tabs: Array<{ id: string; label: string; count: number }>
  matches: number
  action?: ReactNode
  children: ReactNode
}) {
  const { t } = useTranslation()
  if (!loaded)
    return loading ? (
      <div className="space-y-3 py-4">
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
      </div>
    ) : (
      <EmptyState
        compact
        title={t('settings.data.local_storage.toast.load_failed')}
        actionLabel={t('common.retry')}
        onAction={refresh}
      />
    )
  const warning = partial ? (
    <div role="alert" className="flex items-center justify-between gap-3 py-3 text-sm">
      <span>{t('settings.data.local_storage.inventory_incomplete')}</span>
      <Button size="sm" variant="outline" disabled={loading} onClick={refresh}>
        {t('common.retry')}
      </Button>
    </div>
  ) : null
  if (empty) return warning ?? <EmptyState compact title={empty} description={description} />
  const sortLabel = state.descending
    ? t('settings.data.local_storage.sort.smallest_first')
    : t('settings.data.local_storage.sort.largest_first')
  const SortIcon = state.descending ? ArrowDownWideNarrow : ArrowUpNarrowWide
  return (
    <>
      {warning}
      <div className="flex flex-wrap items-center justify-end gap-2 py-2">
        <ToggleGroup
          type="single"
          size="sm"
          className="mr-auto min-w-0 flex-wrap justify-start"
          aria-label={t('settings.data.local_storage.filter.label')}
          value={state.filter}
          onValueChange={(filter) => {
            if (filter) onChange({ ...state, filter })
          }}>
          {tabs.map((tab) => (
            <ToggleGroupItem key={tab.id} value={tab.id} className="h-8 gap-1 px-2 text-xs">
              {tab.label}
              <span className="tabular-nums text-muted-foreground">{tab.count}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <SearchInput
          value={state.query}
          onChange={(e) => onChange({ ...state, query: e.target.value })}
          onClear={() => onChange({ ...state, query: '' })}
          clearLabel={t('common.clear')}
          aria-label={t('settings.data.local_storage.search_placeholder')}
          placeholder={t('settings.data.local_storage.search_placeholder')}
          containerClassName="h-8 min-w-32 flex-1 basis-44 @xl/settings:max-w-52"
          className="text-xs"
        />
        <Tooltip content={sortLabel} asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8"
            aria-label={sortLabel}
            onClick={() => onChange({ ...state, descending: !state.descending })}>
            <SortIcon className="size-4" />
            {t('files.size')}
          </Button>
        </Tooltip>
        {action}
      </div>
      <SettingDivider className={settingsFlatDividerClassName} />
      {matches ? (
        children
      ) : (
        <EmptyState
          compact
          title={t('settings.data.local_storage.worktrees.empty_title')}
          description={t('settings.data.local_storage.worktrees.empty_filtered')}
          actionLabel={t('common.reset')}
          onAction={() => onChange(initialInventory)}
        />
      )}
    </>
  )
}

export function InventoryActions({ size, path, children }: { size: string; path?: string; children: ReactNode }) {
  const { t } = useTranslation()
  return (
    <div className="ml-auto flex shrink-0 items-center gap-2">
      <span className="min-w-16 text-right text-sm font-medium tabular-nums">{size}</span>
      <div className="w-8">
        {path && (
          <Tooltip content={t('common.open')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-8 text-muted-foreground"
              aria-label={t('common.open')}
              onClick={() => handleOpenPath(path)}>
              <FolderOpen className="size-4" />
            </Button>
          </Tooltip>
        )}
      </div>
      <div className="flex min-w-20 justify-end">{children}</div>
    </div>
  )
}
