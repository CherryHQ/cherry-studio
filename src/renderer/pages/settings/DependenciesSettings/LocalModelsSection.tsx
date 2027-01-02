import {
  type LucideIcon,
  Minus,
  ThumbsUp,
  Check,
  CircleAlert,
  CircleHelp,
  CirclePause,
  Download,
  Ellipsis,
  ExternalLink,
  FolderOpen,
  MessageSquareText,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X
} from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { memo, useMemo, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Progress,
  Tabs,
  TabsList,
  TabsTrigger,
  Skeleton,
  Tooltip
} from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { useSharedCacheSelector } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { AgentCreateDialog } from '@renderer/components/resourceCatalog/dialogs/AgentCreateDialog'
import {
  SettingDivider,
  SettingGroup,
  SettingsContentBody,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { useNavigateToWork } from '@renderer/hooks/agent/useNavigateToWork'
import { useLocalModelSnapshot } from '@renderer/hooks/useLocalModel'
import { useLocalModelCatalog } from '@renderer/hooks/useLocalModelCatalog'
import { useLocalModelResidency } from '@renderer/hooks/useLocalModelResidency'
import { useModelMutations } from '@renderer/hooks/useModel'
import { useProviderMutations } from '@renderer/hooks/useProvider'
import { ipcApi } from '@renderer/ipc'
import { LocalModelSettingsDrawer } from '@renderer/pages/settings/ProviderSettings'
import { settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { formatFileSize } from '@renderer/utils/file'
import { cn } from '@renderer/utils/style'
import { LOCAL_LLM_PROVIDER_ID, localLlmUniqueModelId } from '@shared/data/presets/localLlm'
import {
  LOCAL_MODEL_STATUS_CACHE_KEY,
  type LocalChatModelFit,
  type LocalModelBundleId
} from '@shared/data/presets/localModel'
import type { UniqueModelId } from '@shared/data/types/model'
import type { OutputFor } from '@shared/ipc/types'

import { useUninstallLocalModel } from '../useUninstallLocalModel'
import { LocalModelBrowser, LocalModelDetail, LocalModelToolbar } from './LocalModelBrowser'
import {
  filterCatalog,
  rankCatalog,
  normalizeSearchText,
  resolveLocalizedText,
  type CategoryTab,
  type ListedModel
} from './localModelCatalog'
import { AdvancedPanel, DownloadHostAvatar, Monitor } from './LocalModelPanels'

const logger = loggerService.withContext('LocalModelsSection')

const standaloneGroupClassName = cn(settingsFlatGroupClassName, 'mt-0')
const rowDividerClassName = 'my-0 border-t-0 bg-border/70'

/** A short label on the card, the full explanation on hover, and the one action that resolves it. */
const CARD_NOTICES = {
  modelUnavailable: {
    shortKey: 'settings.dependencies.localModels.notice.short.modelUnavailable',
    fullKey: 'settings.dependencies.localModels.notice.modelUnavailable',
    actionKey: 'settings.dependencies.localModels.enable'
  },
  downloadFailed: {
    shortKey: 'settings.dependencies.localModels.notice.short.downloadFailed',
    fullKey: 'settings.dependencies.localModels.notice.downloadFailed',
    actionKey: 'common.retry'
  },
  insufficientDisk: {
    shortKey: 'settings.dependencies.localModels.notice.short.insufficientDisk',
    fullKey: 'backup.error.disk_full',
    actionKey: 'settings.dependencies.localModels.freeSpace'
  },
  incompleteCache: {
    shortKey: 'settings.dependencies.localModels.notice.short.incompleteCache',
    fullKey: 'settings.dependencies.localModels.notice.incompleteCache',
    actionKey: 'settings.dependencies.localModels.repair'
  },
  partial: {
    shortKey: 'settings.dependencies.localModels.notice.short.partial',
    fullKey: 'settings.dependencies.localModels.notice.partial',
    actionKey: 'settings.dependencies.localModels.resume'
  },
  missingAccelerator: {
    shortKey: 'settings.dependencies.localModels.notice.short.missingAccelerator',
    fullKey: 'settings.dependencies.localModels.notice.missingAccelerator',
    actionKey: 'settings.dependencies.localModels.repair'
  },
  importFailed: {
    shortKey: 'settings.dependencies.localModels.notice.short.importFailed',
    fullKey: 'settings.dependencies.localModels.notice.importFailed',
    actionKey: 'settings.dependencies.localModels.importRuntime'
  },
  missingRuntime: {
    shortKey: 'settings.dependencies.localModels.notice.short.missingRuntime',
    fullKey: 'settings.dependencies.localModels.notice.missingRuntime',
    actionKey: 'settings.dependencies.localModels.complete'
  },
  incompatibleRuntime: {
    shortKey: 'settings.dependencies.localModels.notice.short.incompatibleRuntime',
    fullKey: 'settings.dependencies.localModels.notice.incompatibleRuntime',
    actionKey: 'settings.dependencies.localModels.uninstall'
  }
} as const

type CardNotice = keyof typeof CARD_NOTICES

const DOWNLOAD_STAGE_KEYS = {
  preparing: 'settings.dependencies.localModels.stage.preparing',
  runtime: 'settings.dependencies.localModels.stage.runtime',
  weights: 'settings.dependencies.localModels.stage.weights',
  verifying: 'settings.dependencies.localModels.stage.verifying'
} as const

function formatEta(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds))
  if (whole < 60) return `${whole}s`
  const mins = Math.floor(whole / 60)
  const secs = whole % 60
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`
}

const EMPTY_CATALOG: ListedModel[] = []

/**
 * Settings-specific notice state layered over the shared local-model lifecycle.
 */
function useLocalModelRow(
  id: LocalModelBundleId,
  name: string,
  refresh: ModelRowProps['refresh'],
  onCreateAgent?: ModelRowProps['onCreateAgent']
) {
  const { t } = useTranslation()
  const localModel = useLocalModelSnapshot(id)
  const { enableProvider } = useProviderMutations(LOCAL_LLM_PROVIDER_ID)
  const { updateModel } = useModelMutations()
  const [notice, setNotice] = useState<CardNotice | null>(null)
  const deploying = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => {
      deploying.current?.abort()
      deploying.current = null
    }
  }, [])

  const download = async () => {
    if (deploying.current) return
    const intent = new AbortController()
    deploying.current = intent
    setNotice(null)
    let checkingModel = false
    try {
      const current =
        onCreateAgent && localModel.status === 'ready'
          ? await ipcApi.request('local_model.get_status', { id })
          : undefined
      if (current?.missingAccelerator && current.status === 'ready') {
        const repaired = await ipcApi.request('local_model.download', { id, repairAccelerator: true })
        if (repaired.result !== 'ready') return
      } else if (current?.status !== 'ready' && !(await localModel.download())) return
      if (current?.missingAccelerator || current?.status !== 'ready') refresh('installation')
      if (!onCreateAgent) {
        toast.success(t('settings.dependencies.localModels.toast.ready', { name }))
        return
      }
      if (intent.signal.aborted) return
      if (
        (!current || current.missingAccelerator || current.status !== 'ready') &&
        (await ipcApi.request('local_model.get_status', { id })).missingAccelerator
      )
        return
      if (intent.signal.aborted) return
      checkingModel = true
      const modelId = localLlmUniqueModelId(id)
      const [model, provider] = await Promise.all([
        dataApiService.get(`/models/${modelId}`),
        dataApiService.get(`/providers/${LOCAL_LLM_PROVIDER_ID}`)
      ])
      if (intent.signal.aborted) return
      if (model?.isEnabled && provider?.isEnabled) onCreateAgent(modelId, name)
      else setNotice('modelUnavailable')
    } catch {
      if (!intent.signal.aborted) setNotice(checkingModel ? 'modelUnavailable' : 'downloadFailed')
    } finally {
      if (deploying.current === intent) deploying.current = null
    }
  }

  /** Re-enables the local provider and this model, then resumes where "use" left off. */
  const enable = async () => {
    try {
      await enableProvider()
      await updateModel(LOCAL_LLM_PROVIDER_ID, id, { isEnabled: true })
    } catch (error) {
      logger.warn('Failed to enable the local chat model', error as Error)
      return
    }
    setNotice(null)
    await download()
  }

  /** Copies the bundle's shared runtimes from a folder the user picks, for offline machines. */
  const importRuntime = async () => {
    setNotice(null)
    const sourcePath = await ipcApi.request('file.select_folder', {
      title: t('settings.dependencies.localModels.importRuntime')
    })
    if (!sourcePath) return
    try {
      await localModel.importRuntime(sourcePath)
      refresh('installation')
    } catch {
      setNotice('importFailed')
    }
  }

  return {
    ...localModel,
    enable,
    cancel: () => {
      deploying.current?.abort()
      return localModel.cancel()
    },
    notice: modelNotice(localModel, notice),
    download,
    importRuntime
  }
}

function modelNotice(model: ReturnType<typeof useLocalModelSnapshot>, notice?: CardNotice | null): CardNotice | null {
  if (model.errorCode === 'insufficient_disk') return 'insufficientDisk'
  if (model.hintCode === 'incompatible_runtime') return 'incompatibleRuntime'
  if (model.status === 'ready' && model.missingAccelerator) return 'missingAccelerator'
  if (notice && (notice !== 'modelUnavailable' || model.status === 'ready')) return notice
  if (model.status === 'error') {
    if (model.errorCode !== 'incomplete_cache') return 'downloadFailed'
    return model.keptBytes ? 'partial' : 'incompleteCache'
  }
  if (model.hintCode === 'missing_shared_runtime') return 'missingRuntime'
  return model.status === 'not_downloaded' && model.keptBytes ? 'partial' : null
}

function useModelRows(models: ListedModel[]) {
  const { t, i18n } = useTranslation()
  const language = i18n?.language ?? 'en-US'
  return useMemo(
    () =>
      models.map((model) => {
        const { id, display } = model
        const title = display?.nameKey ? t(display.nameKey) : (resolveLocalizedText(display?.name, language) ?? id)
        const suffix = display?.quant && ` ${display.quant}`
        const name = suffix && title.endsWith(suffix) ? title.slice(0, -suffix.length) : title
        // Only use bundled translations when the catalog lacks the current language.
        const summaryKey = `settings.dependencies.localModels.summary.${id}`
        const summary = resolveLocalizedText(
          display?.summary,
          language,
          i18n?.exists(summaryKey) ? t(summaryKey) : undefined
        )
        const alias = `settings.dependencies.localModels.${model.task}.name`
        const search = [
          id,
          name,
          i18n?.exists(alias) ? t(alias) : '',
          display?.vendor,
          display?.format,
          display?.engine,
          ...(display?.repoLinks ?? []),
          display?.quant,
          display?.repository,
          model.versions?.available?.engine,
          model.versions?.installed?.engine,
          summary
        ]
          .join(' ')
          .toLowerCase()
        return { ...model, name, summary, search, normalizedSearch: normalizeSearchText(search) }
      }),
    [models, language, t, i18n]
  )
}

type ModelEntry = ReturnType<typeof useModelRows>[number]

/** Spec AC1: each fit keeps its icon and label; the Badge variant carries the tone. */
const FIT_BADGES = {
  recommended: { Icon: ThumbsUp, labelKey: 'settings.dependencies.localModels.fit.recommended', variant: 'info' },
  runnable: { Icon: Minus, labelKey: 'settings.dependencies.localModels.fit.runnable', variant: 'secondary' },
  unverified: { Icon: CircleHelp, labelKey: 'settings.dependencies.localModels.fit.unverified', variant: 'secondary' },
  not_recommended: {
    Icon: CircleAlert,
    labelKey: 'settings.dependencies.localModels.fit.not_recommended',
    variant: 'error'
  }
} as const satisfies Record<
  LocalChatModelFit,
  { Icon: LucideIcon; labelKey: string; variant: 'info' | 'warning' | 'secondary' | 'error' }
>

function FitBadge({ fit }: { fit: LocalChatModelFit }) {
  const { t } = useTranslation()
  const { Icon, labelKey, variant } = FIT_BADGES[fit]
  return (
    <Badge variant={variant} className="rounded-md px-1.5 py-0 text-[11px] leading-5 font-semibold">
      {/* Two-tone glyph: the filled body at low opacity under the full-strength outline. */}
      <Icon className="text-current" aria-hidden="true" fill="currentColor" fillOpacity={0.25} />
      {t(labelKey)}
    </Badge>
  )
}

const CatalogStatus = memo(function CatalogStatus({
  model,
  installed,
  loaded
}: {
  model: ModelEntry
  installed: boolean
  loaded: boolean
}) {
  const { t } = useTranslation()
  const snapshot = useLocalModelSnapshot(model.id)
  if (snapshot.status === 'downloading') {
    const percent = snapshot.stage === 'runtime' ? (snapshot.runtimePercent ?? snapshot.percent) : snapshot.percent
    return (
      <span className="text-info-subtle-foreground">
        {t('settings.dependencies.localModels.status.downloading')} {percent}%
      </span>
    )
  }
  if (loaded || installed)
    return (
      <span className="inline-flex items-center gap-1 text-success-subtle-foreground">
        <Check className="size-3.5 shrink-0" />
        {t(loaded ? 'settings.dependencies.localModels.loaded' : 'settings.dependencies.localModels.status.ready')}
      </span>
    )
  const notice = modelNotice(snapshot)
  if (notice)
    return (
      <span className="text-muted-foreground">
        {t(CARD_NOTICES[notice].shortKey, { size: formatFileSize(snapshot.keptBytes ?? 0) })}
      </span>
    )
  if (model.task !== 'llm')
    return <span className="text-muted-foreground">{t('settings.dependencies.localModels.machine.notInstalled')}</span>
  return <FitBadge fit={snapshot.status === 'unsupported' ? 'not_recommended' : (model.memory?.fit ?? 'unverified')} />
})

type Residency = OutputFor<'local_model.get_loaded_models'>
interface ModelRowProps extends ModelEntry {
  state?: NonNullable<Residency>['state']
  busy: boolean
  refresh: (target: 'catalog' | 'installation' | 'session') => void
  variants: ModelEntry[]
  select: (id: string) => void
  onCreateAgent: (modelId: UniqueModelId, name: string) => void
  onFreeSpace: () => void
}

const ModelRow = memo(function ModelRow({
  id,
  task,
  weightBytes,
  updateBytes,
  versions,
  name,
  summary,
  state,
  busy,
  refresh,
  display,
  memory,

  variants,
  select,
  onCreateAgent,
  onFreeSpace
}: ModelRowProps) {
  const { t } = useTranslation()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const { removing, uninstall } = useUninstallLocalModel(id, name)

  const sources = display?.repoLinks ?? []
  const {
    status,
    isStatusResolved,
    percent,
    runtimePercent,
    remainingDownloadBytes,
    keptBytes,
    stage,
    source,
    bytesPerSecond,
    etaSeconds,
    errorDetail,
    notice,
    download,
    cancel,
    enable,
    importRuntime
  } = useLocalModelRow(id, name, refresh, task === 'llm' ? onCreateAgent : undefined)
  // Uninstall updates live status before the next catalog fetch.
  const release =
    isStatusResolved && status === 'not_downloaded' && !keptBytes
      ? versions?.available
      : (versions?.installed ?? versions?.pending ?? versions?.available)
  const downloadProgress = stage === 'runtime' ? (runtimePercent ?? percent) : percent
  const isChat = task === 'llm'
  const ready = status === 'ready'
  const installedOnDisk =
    Boolean(versions?.installed) && !(isStatusResolved && status === 'not_downloaded' && !keptBytes)
  const hasLocalFiles = ready || Boolean(keptBytes) || Boolean(versions?.pending) || installedOnDisk
  const [pending, setPending] = useState(false)
  const manage = async (
    route: 'local_model.load' | 'local_model.unload' | 'local_model.cancel_load' | 'local_model.update_runtime'
  ) => {
    setPending(true)
    try {
      await ipcApi.request(route, { id })
    } catch (error) {
      logger.warn('Local model operation failed', error as Error)
      toast.error(t('common.error'))
    } finally {
      setPending(false)
      refresh(route === 'local_model.update_runtime' ? 'installation' : 'session')
    }
  }
  const openFolder = async () => {
    try {
      await ipcApi.request('local_model.open_folder', { id })
    } catch (error) {
      logger.warn('Failed to open local model folder', error as Error)
      toast.error(t('library.skill_detail.open_folder_failed'))
    }
  }
  const updateRelease = async () => {
    const releaseId = versions?.available?.releaseId
    if (!releaseId) return
    try {
      const { result } = await ipcApi.request('local_model.download', { id, releaseId })
      if (result === 'ready') toast.success(t('common.update_success'))
    } catch {
      toast.error(t('settings.dependencies.localModels.notice.downloadFailed'))
      refresh('catalog')
    }
  }
  const downloading = status === 'downloading'
  const retrying = status === 'error'
  const fit = isChat ? (status === 'unsupported' ? 'not_recommended' : (memory?.fit ?? 'unverified')) : null

  const remainingSize =
    !ready && remainingDownloadBytes != null && remainingDownloadBytes > 0
      ? formatFileSize(remainingDownloadBytes)
      : undefined
  const remainingText =
    remainingSize &&
    (weightBytes == null || remainingSize !== formatFileSize(weightBytes)) &&
    t('settings.dependencies.localModels.remainingDownload', { size: remainingSize })
  const memoryText =
    isChat &&
    !ready &&
    memory?.bytes !== undefined &&
    t('settings.dependencies.localModels.memoryNeed', { size: formatFileSize(memory.bytes) })

  let statusLine: ReactNode = null
  if (notice) {
    // Resumable states are not failures: the files on disk only need the rest fetched.
    const resumable = notice === 'missingRuntime' || notice === 'partial'
    const Icon = notice === 'partial' ? CirclePause : resumable ? CircleHelp : CircleAlert
    statusLine = (
      <span
        className={cn(
          'inline-flex max-w-full min-w-0 items-center gap-1.5',
          resumable ? 'text-info-subtle-foreground' : 'text-destructive'
        )}
        title={t(CARD_NOTICES[notice].fullKey)}>
        <Icon className="size-3.5 shrink-0 text-current" aria-hidden="true" />
        <span className="truncate">{t(CARD_NOTICES[notice].shortKey, { size: formatFileSize(keptBytes ?? 0) })}</span>
        {notice === 'missingRuntime' && remainingDownloadBytes !== undefined && remainingDownloadBytes > 0 && (
          <span className="shrink-0">· {formatFileSize(remainingDownloadBytes)}</span>
        )}
      </span>
    )
  } else if (ready) {
    statusLine = (
      <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
        <Check className="size-3.5 shrink-0 text-success" aria-hidden="true" />
        <span className="text-success-subtle-foreground">
          {state === 'loading'
            ? t('common.loading')
            : state === 'running'
              ? t('settings.dependencies.localModels.running')
              : state === 'loaded'
                ? t('settings.dependencies.localModels.loaded')
                : t('settings.dependencies.localModels.status.ready')}
        </span>
        {versions?.installed?.runtimeVersion && <span>v{versions.installed.runtimeVersion}</span>}
      </span>
    )
  } else {
    const facts = [memoryText, remainingText].filter(Boolean)
    if (facts.length > 0) {
      statusLine = <span className="block text-muted-foreground">{facts.join(' · ')}</span>
    }
  }

  let action: ReactNode = null
  if (notice === 'incompatibleRuntime') {
    action = hasLocalFiles ? (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-8"
        disabled={removing || (isChat && (pending || Boolean(state && busy)))}
        onClick={async () => {
          if (await uninstall({ speechRecognition: task === 'asr' })) refresh('installation')
        }}>
        <Trash2 className="size-3.5" />
        {t(CARD_NOTICES.incompatibleRuntime.actionKey)}
      </Button>
    ) : (
      <Button type="button" variant="outline" size="sm" className="h-8" disabled>
        <Download className="size-3.5" />
        {t('settings.dependencies.localModels.download')}
      </Button>
    )
  } else if (notice) {
    const resolve = () => {
      if (notice === 'insufficientDisk') onFreeSpace()
      else if (notice === 'importFailed') void importRuntime()
      else void (notice === 'modelUnavailable' ? enable() : download())
    }
    action = (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-8"
        disabled={removing || (status === 'unsupported' && notice !== 'insufficientDisk')}
        onClick={resolve}>
        {(notice === 'downloadFailed' || notice === 'incompleteCache') && <RefreshCw className="size-3.5" />}
        {notice === 'importFailed' && <FolderOpen className="size-3.5" />}
        {(notice === 'missingRuntime' || notice === 'partial') && <Download className="size-3.5" />}
        {t(CARD_NOTICES[notice].actionKey)}
      </Button>
    )
    // A model whose runtime is missing, damaged or still downloading is exactly the case the offline
    // import exists for, so the action has to stay reachable beside the notice's own action.
    // Chat bundles have no install record before their first download completes, so an offline import
    // cannot succeed for them; keep the action to the bundles it can actually repair.
    if (
      !ready &&
      !isChat &&
      notice !== 'importFailed' &&
      notice !== 'modelUnavailable' &&
      notice !== 'insufficientDisk'
    ) {
      action = (
        <div className="flex items-center gap-1.5">
          {action}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8"
            disabled={removing || status === 'unsupported'}
            onClick={() => void importRuntime()}>
            <FolderOpen className="size-3.5" />
            {t('settings.dependencies.localModels.importRuntime')}
          </Button>
        </div>
      )
    }
  } else if (!ready || isChat) {
    action = (
      <Button
        type="button"
        variant="default"
        size="sm"
        className="h-8"
        disabled={removing || status === 'unsupported'}
        onClick={() => void download()}>
        {ready ? (
          <MessageSquareText className="size-3.5" />
        ) : retrying ? (
          <RefreshCw className="size-3.5" />
        ) : (
          <Download className="size-3.5" />
        )}
        {t(ready ? 'settings.dependencies.localModels.use' : 'settings.dependencies.localModels.download')}
      </Button>
    )
    if (!ready && !isChat) {
      action = (
        <div className="flex items-center gap-1.5">
          {action}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8"
            disabled={removing || status === 'unsupported'}
            onClick={() => void importRuntime()}>
            <FolderOpen className="size-3.5" />
            {t('settings.dependencies.localModels.importRuntime')}
          </Button>
        </div>
      )
    }
  }

  const progress = (
    <>
      {downloading ? (
        <div className="mt-1.5 max-w-md space-y-1.5 text-xs">
          <Progress value={downloadProgress} className="h-1.5" />
          <div className="flex justify-between gap-2 text-muted-foreground tabular-nums">
            <span className="inline-flex min-w-0 items-center gap-1 truncate">
              <span className="truncate">
                {t(stage ? DOWNLOAD_STAGE_KEYS[stage] : 'settings.dependencies.localModels.status.downloading')}
              </span>
              {(stage === 'weights' || (stage === 'runtime' && runtimePercent !== undefined)) && source && (
                <span className="inline-flex shrink-0 items-center gap-1">
                  {'·'}
                  <DownloadHostAvatar host={source} size={14} />
                  <span>{source}</span>
                </span>
              )}
            </span>
            <span className="shrink-0">
              {stage !== 'verifying' && bytesPerSecond !== undefined && bytesPerSecond > 0 && (
                <>
                  {formatFileSize(bytesPerSecond)}/s
                  {etaSeconds !== undefined && etaSeconds > 0 && ` · ${formatEta(etaSeconds)}`}
                  {' · '}
                </>
              )}
              {downloadProgress}%
            </span>
          </div>
        </div>
      ) : (
        statusLine && (
          <div className="text-xs leading-5 tabular-nums">
            {statusLine}
            {notice === 'incompatibleRuntime' && (
              <p className="mt-1 text-muted-foreground">{t(CARD_NOTICES.incompatibleRuntime.fullKey)}</p>
            )}
            {notice === 'downloadFailed' &&
              errorDetail?.attempts.map(({ url, reason }) => (
                <span key={url} className="block font-mono break-all text-muted-foreground">
                  {reason} · {url}
                </span>
              ))}
          </div>
        )
      )}
    </>
  )
  const actions = (
    <div className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-2 empty:hidden">
      {ready && isChat && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8"
          disabled={removing || (state !== 'loading' && (busy || pending))}
          onClick={() =>
            void manage(
              state === 'loading'
                ? 'local_model.cancel_load'
                : state === 'loaded'
                  ? 'local_model.unload'
                  : 'local_model.load'
            )
          }>
          {state === 'loading'
            ? t('common.cancel')
            : state === 'loaded' || state === 'running'
              ? t('settings.dependencies.localModels.unload')
              : t('settings.dependencies.localModels.load')}
        </Button>
      )}
      {downloading ? (
        <Button type="button" variant="outline" size="sm" className="h-8" onClick={() => void cancel()}>
          <X className="size-3.5" aria-hidden="true" />
          {t('settings.dependencies.localModels.cancel')}
        </Button>
      ) : (
        action
      )}
    </div>
  )
  const more = (
    <>
      {(hasLocalFiles || isChat || sources.length > 0) && (
        <DropdownMenu modal={false}>
          <Tooltip title={t('common.more')} asChild>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-8 text-muted-foreground"
                disabled={removing}
                aria-label={`${name} · ${t('common.more')}`}>
                <Ellipsis className="size-4" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent align="end">
            {ready && versions?.runtimeUpdate && (
              <DropdownMenuItem disabled={busy || pending} onSelect={() => void manage('local_model.update_runtime')}>
                <RefreshCw />
                {t('settings.dependencies.localModels.updateRuntime')} · v
                {versions.runtimeUpdateVersion ?? versions.available?.runtimeVersion}
              </DropdownMenuItem>
            )}
            {isChat && !downloading && status !== 'unsupported' && (
              <DropdownMenuItem onSelect={() => setSettingsOpen(true)}>
                <SlidersHorizontal />
                {t('common.settings')}
              </DropdownMenuItem>
            )}
            {ready && updateBytes !== undefined && (
              <DropdownMenuItem onSelect={() => void updateRelease()}>
                <RefreshCw />
                {t('settings.dependencies.update')}
                {updateBytes > 0 && (
                  <span className="text-xs text-muted-foreground">{formatFileSize(updateBytes)}</span>
                )}
              </DropdownMenuItem>
            )}
            {ready && (
              <DropdownMenuItem onSelect={() => void openFolder()}>
                <FolderOpen />
                {t('library.skill_detail.open_folder')}
              </DropdownMenuItem>
            )}
            {sources.length > 0 && (
              <>
                <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                  {t('settings.dependencies.localModels.sources')}
                </DropdownMenuLabel>
                {sources.map((repo) => (
                  <DropdownMenuItem key={repo} asChild>
                    <a href={`https://huggingface.co/${repo}`} target="_blank" rel="noreferrer" title={repo}>
                      <ExternalLink />
                      <span className="truncate">{repo}</span>
                    </a>
                  </DropdownMenuItem>
                ))}
              </>
            )}
            {hasLocalFiles && (
              <>
                {(isChat || sources.length > 0) && <DropdownMenuSeparator />}
                <DropdownMenuItem
                  disabled={isChat && (pending || Boolean(state && busy))}
                  variant="destructive"
                  onSelect={async () => {
                    if (await uninstall({ speechRecognition: task === 'asr' })) refresh('installation')
                  }}>
                  <Trash2 />
                  {t('settings.dependencies.localModels.uninstall')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {settingsOpen && (
        <LocalModelSettingsDrawer
          installed={ready}
          modelId={id}
          name={name}
          onClose={() => {
            setSettingsOpen(false)
            refresh('catalog')
          }}
        />
      )}
    </>
  )
  return (
    <LocalModelDetail
      model={{ id, task, display, name, summary, versions, weightBytes, memory }}
      release={release}
      variants={variants}
      more={more}
      actions={actions}
      select={select}>
      <div className={cn('flex min-w-0 flex-wrap items-center gap-2', downloading && 'basis-full')}>
        {fit && !ready && notice !== 'incompatibleRuntime' && <FitBadge fit={fit} />}
        <div className="min-w-0 grow">{progress}</div>
      </div>
    </LocalModelDetail>
  )
})

const LocalModelsSection: FC<{ initialCategory?: CategoryTab; initialId?: string }> = ({
  initialCategory = 'all',
  initialId
}) => {
  const { t } = useTranslation()
  const navigateToWork = useNavigateToWork()
  const [agentModel, setAgentModel] = useState<UniqueModelId | null>(null)
  const agentCreated = useRef(false)
  const { data, error, isLoading, reload, refreshInstallation } = useLocalModelCatalog()
  const { data: residency, mutate: refreshSession } = useLocalModelResidency()
  const models = useModelRows(data?.models ?? EMPTY_CATALOG)
  const refresh = useCallback<ModelRowProps['refresh']>(
    (target) => {
      if (target === 'catalog') return void reload()
      if (target === 'installation') refreshInstallation()
      void refreshSession()
    },
    [reload, refreshInstallation, refreshSession]
  )
  const [tab, setTab] = useState<CategoryTab>(initialCategory)
  const [view, setView] = useState('discover')
  const [recommended, setRecommended] = useState(true)
  const [bySize, setBySize] = useState(false)
  const local = view === 'local'
  const [selected, select] = useState<string | undefined>(
    initialId === 'voice-resources' ? 'funasr-nano-int8' : initialId
  )
  const [query, setQuery] = useState('')
  const changeView = useCallback((value: string) => {
    setView(value)
    setRecommended(true)
    setBySize(false)
    setQuery('')
    setTab('all')
    select(undefined)
  }, [])
  const statuses = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([snapshots]) =>
    Object.fromEntries(models.map(({ id }) => [id, snapshots?.[id]?.status ?? 'not_downloaded']))
  )
  const localIds = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([snapshots]) =>
    local
      ? models
          .filter(({ id, versions }) => {
            const snapshot = snapshots?.[id]
            return snapshot
              ? snapshot.status === 'ready' ||
                  snapshot.status === 'downloading' ||
                  Boolean(snapshot.keptBytes) ||
                  snapshot.hintCode === 'missing_shared_runtime' ||
                  (snapshot.status === 'unsupported' && Boolean(versions?.installed || versions?.pending))
              : Boolean(versions?.installed || versions?.pending)
          })
          .map((m) => m.id)
      : undefined
  )
  const available = useMemo(
    () => rankCatalog(localIds ? models.filter((m) => localIds.includes(m.id)) : models, statuses),
    [models, statuses, localIds]
  )
  const {
    categories,
    activeTab,
    models: visibleModels,
    empty,
    firstDownloaded
  } = useMemo(() => filterCatalog(available, statuses, tab, query), [available, statuses, tab, query])
  const unsupported = !local && models.length > 0 && available.length === 0

  const showToolbar = data && !unsupported && (view === 'discover' || (local && available.length > 0))
  const preferred =
    view === 'discover' && !query.trim()
      ? (['recommended', 'runnable'] as const).find((fit) => visibleModels.some((model) => model.memory?.fit === fit))
      : undefined

  const onCreateAgent = useCallback(
    (modelId: UniqueModelId, name: string) => {
      if (agentModel) {
        toast.success(t('settings.dependencies.localModels.toast.readyToUse', { name }))
        return
      }
      agentCreated.current = false
      select(undefined)
      setAgentModel(modelId)
    },
    [agentModel, t]
  )
  const onFreeSpace = useCallback(() => {
    if (firstDownloaded) return changeView('local')
    setTab('all')
    setQuery('')
  }, [changeView, firstDownloaded])
  const renderRow = (model: ModelEntry, variants: ModelEntry[]) => (
    <ModelRow
      key={model.id}
      {...model}
      variants={variants}
      select={select}
      state={residency?.id === model.id ? residency.state : undefined}
      busy={model.task === 'llm' && (residency?.state === 'loading' || residency?.state === 'running')}
      refresh={refresh}
      onCreateAgent={onCreateAgent}
      onFreeSpace={onFreeSpace}
    />
  )

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SettingsContentBody className="min-h-0 shrink-0 pb-0!" innerClassName="@container">
        <div className="mb-4 grid shrink-0 grid-cols-[auto_1fr] items-center gap-x-4 gap-y-3 px-4 @3xl:grid-cols-[auto_auto_minmax(12rem,1fr)]">
          <SettingsPageHeader
            title={t('settings.dependencies.localModels.title')}
            inset={false}
            className="mb-0 @2xl/settings:mb-0"
          />
          {data && !unsupported && (
            <Tabs
              value={view}
              onValueChange={changeView}
              className="col-span-full row-start-2 min-w-0 justify-self-start @3xl:col-span-1 @3xl:col-start-2 @3xl:row-start-1">
              <TabsList className="h-auto max-w-full flex-wrap gap-0.5 rounded-[10px] p-0.75 *:h-6.5 *:flex-auto *:rounded-[7px] *:aria-selected:font-semibold @xs:min-w-66">
                <TabsTrigger value="discover">{t('extensions.nav.discover')}</TabsTrigger>
                <TabsTrigger value="local">{t('settings.skills.source.local')}</TabsTrigger>
                <TabsTrigger value="monitor">{t('settings.dependencies.localModels.machine.monitor')}</TabsTrigger>
                <TabsTrigger value="advanced">{t('settings.dependencies.localModels.machine.advanced')}</TabsTrigger>
              </TabsList>
            </Tabs>
          )}
          {showToolbar && (
            <div className="flex min-w-0 items-center justify-end gap-2">
              <LocalModelToolbar
                key={view}
                query={query}
                setQuery={setQuery}
                categories={categories}
                category={activeTab}
                setCategory={setTab}
                preferred={preferred}
                recommended={recommended}
                setRecommended={setRecommended}
                bySize={bySize}
                setBySize={setBySize}
              />
            </div>
          )}
        </div>
        {error && (
          <div role="alert" className="flex items-center gap-2 px-4 py-2">
            {t('common.error')}
            <Button variant="outline" size="sm" onClick={() => void reload()}>
              {t('common.retry')}
            </Button>
          </div>
        )}
      </SettingsContentBody>
      {isLoading && !data ? (
        <SettingsContentColumn aria-busy="true" contentProps={{ className: 'pt-0!' }}>
          <div className="mb-5 flex flex-wrap items-center justify-between gap-2 px-4">
            <Skeleton className="h-8 w-80 max-w-full" />
            <Skeleton className="h-8 w-56 max-w-full" />
          </div>
          <SettingGroup variant="plain" className={standaloneGroupClassName}>
            <SettingDivider aria-hidden="true" className={rowDividerClassName} />
            {Array.from({ length: 5 }, (_, index) => (
              <div key={index}>
                <div className="flex items-center gap-3 py-3.5">
                  <Skeleton className="size-8 shrink-0 rounded-lg" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <Skeleton className="h-4 w-48 max-w-full" />
                    <Skeleton className="h-3.5 w-72 max-w-full" />
                  </div>
                  <Skeleton className="h-8 w-20 shrink-0" />
                </div>
                <SettingDivider aria-hidden="true" className={rowDividerClassName} />
              </div>
            ))}
          </SettingGroup>
        </SettingsContentColumn>
      ) : !data ? null : unsupported ? (
        <p role="status" className="grid flex-1 place-items-center text-center text-sm text-muted-foreground">
          {t('settings.dependencies.localModels.unsupported')}
        </p>
      ) : view === 'monitor' || view === 'advanced' ? (
        <SettingsContentColumn contentProps={{ className: 'pt-0!' }}>
          {view === 'monitor' ? (
            <Monitor host={data.host} residency={residency} models={models} />
          ) : (
            <AdvancedPanel session={residency?.session} onUpdated={() => refresh('installation')} />
          )}
        </SettingsContentColumn>
      ) : local && !available.length ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3">
          <p role="status" className="text-sm text-muted-foreground">
            {t('settings.dependencies.localModels.emptyLocal')}
          </p>
          <Button variant="outline" onClick={() => changeView('discover')}>
            {t('extensions.nav.discover')}
          </Button>
        </div>
      ) : (
        <>
          <LocalModelBrowser
            key={view}
            models={visibleModels}
            statuses={statuses}
            bySize={bySize}
            fit={recommended ? preferred : undefined}
            loaded={residency?.id}
            selected={selected}
            select={select}
            renderStatus={(model, installed) => (
              <CatalogStatus model={model} installed={installed} loaded={model.id === residency?.id} />
            )}
            renderDetail={renderRow}
          />
          {empty && (
            <p role="status" className="grid flex-1 place-items-center text-center text-sm text-muted-foreground">
              {t('settings.dependencies.localModels.noMatches')}
            </p>
          )}
        </>
      )}
      {agentModel && (
        <AgentCreateDialog
          open
          initialModelId={agentModel}
          onCreated={() => {
            agentCreated.current = true
          }}
          onOpenChange={(open) => {
            if (open) return
            if (!agentCreated.current) {
              const bundle = models.find((model) => localLlmUniqueModelId(model.id) === agentModel)
              if (bundle) {
                toast.info(
                  t('settings.dependencies.localModels.toast.notCreated', {
                    name: bundle.name
                  })
                )
              }
            }
            setAgentModel(null)
          }}
          onStartConversation={(agentId) => navigateToWork({ agentId })}
        />
      )}
    </div>
  )
}

export default LocalModelsSection
