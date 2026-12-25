import { useNavigate } from '@tanstack/react-router'
import {
  type LucideIcon,
  Boxes,
  Check,
  CircleAlert,
  CircleHelp,
  CirclePause,
  Download,
  Ellipsis,
  ExternalLink,
  MessageSquareText,
  Mic,
  Minus,
  RefreshCw,
  ScanText,
  Search,
  SlidersHorizontal,
  ThumbsUp,
  Trash2,
  Volume2,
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
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Progress,
  SegmentedControl,
  Skeleton,
  Tooltip
} from '@cherrystudio/ui'
import { type IconRef, providerIconRef, useIcon } from '@cherrystudio/ui/icons'
import { dataApiService } from '@data/DataApiService'
import { useSharedCacheSelector } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { AgentCreateDialog } from '@renderer/components/resourceCatalog/dialogs/AgentCreateDialog'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { ModelTag } from '@renderer/components/tags/Model'
import { useLocalModelSnapshot } from '@renderer/hooks/useLocalModel'
import { useLocalModelCatalog } from '@renderer/hooks/useLocalModelCatalog'
import { useLocalModelResidency } from '@renderer/hooks/useLocalModelResidency'
import { useModelMutations } from '@renderer/hooks/useModel'
import { useProviderMutations } from '@renderer/hooks/useProvider'
import { localMemoryModeKeys } from '@renderer/i18n/label'
import { ipcApi } from '@renderer/ipc'
import { LocalModelSettingsDrawer } from '@renderer/pages/settings/ProviderSettings'
import { settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { formatFileSize } from '@renderer/utils/file'
import { getModelDisplayCapabilityTags, getModelLogoRef } from '@renderer/utils/model'
import { cn } from '@renderer/utils/style'
import { LOCAL_EMBEDDING_MODEL_NAME } from '@shared/data/presets/localEmbedding'
import { LOCAL_LLM_PROVIDER_ID, localLlmUniqueModelId } from '@shared/data/presets/localLlm'
import {
  LOCAL_MODEL_STATUS_CACHE_KEY,
  type LocalChatModelFit,
  type LocalModelBundleId,
  type LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'
import type { UniqueModelId } from '@shared/data/types/model'
import type { OutputFor } from '@shared/ipc/types'

import { useUninstallLocalModel } from '../useUninstallLocalModel'
import {
  CATEGORY_LABEL_KEYS,
  GROUP_TITLE_KEYS,
  filterCatalog,
  rankCatalog,
  normalizeSearchText,
  resolveLocalizedText,
  type CategoryTab,
  type ListedModel
} from './localModelCatalog'
import { backends, MachineButton } from './MachineButton'

const logger = loggerService.withContext('LocalModelsSection')

const flatGroupClassName = cn(settingsFlatGroupClassName, 'first:mt-0')
const standaloneGroupClassName = cn(settingsFlatGroupClassName, 'mt-0')
const rowDividerClassName = 'my-0 border-t-0 bg-border/70'

/** Spec AC1: each fit keeps its icon and label; the Badge variant carries the tone. */
const FIT_BADGES = {
  recommended: { Icon: ThumbsUp, labelKey: 'settings.dependencies.localModels.fit.recommended', variant: 'info' },
  runnable: { Icon: Minus, labelKey: 'settings.dependencies.localModels.fit.runnable', variant: 'warning' },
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
  missingRuntime: {
    shortKey: 'settings.dependencies.localModels.notice.short.missingRuntime',
    fullKey: 'settings.dependencies.localModels.notice.missingRuntime',
    actionKey: 'settings.dependencies.localModels.complete'
  }
} as const

type CardNotice = keyof typeof CARD_NOTICES

type DownloadPart = keyof NonNullable<LocalModelStatusSnapshot['downloadPlan']>
const DOWNLOAD_PART_KEYS = {
  weights: 'settings.dependencies.localModels.plan.weights',
  projector: 'settings.dependencies.localModels.plan.projector',
  runtime: 'settings.dependencies.localModels.plan.runtime',
  decoder: 'settings.dependencies.localModels.plan.decoder',
  accelerator: 'settings.dependencies.localModels.plan.accelerator'
} as const satisfies Record<DownloadPart, string>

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

// Non-chat bundles have no registry display metadata.
const MODEL_CARDS = {
  'qwen3-asr-1.7b-8bit': {
    icon: <Mic className="size-4" />,
    nameKey: 'settings.voice.model.qwen3_asr',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3-asr-1.7b-8bit',
    sources: ['Qwen/Qwen3-ASR-1.7B-hf']
  },
  'kokoro-multi-lang-v1.1': {
    icon: <Volume2 className="size-4" />,
    nameKey: 'settings.voice.model.kokoro_tts',
    summaryKey: 'settings.dependencies.localModels.summary.kokoro-multi-lang-v1.1',
    sources: ['csukuangfj/kokoro-multi-lang-v1_1']
  },
  'qwen3-tts-0.6b-customvoice-8bit': {
    icon: <Volume2 className="size-4" />,
    nameKey: 'settings.voice.model.qwen3_tts',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3-tts-0.6b-customvoice-8bit',
    sources: ['Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice']
  },
  'funasr-nano-int8': {
    icon: <Mic className="size-4" />,
    nameKey: 'settings.voice.model.funasr',
    logo: providerIconRef('modelscope'),
    summaryKey: 'settings.dependencies.localModels.summary.funasr-nano-int8',
    sources: ['csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30']
  },
  'qwen3-embedding-0.6b': {
    icon: <Boxes className="size-4" />,
    name: LOCAL_EMBEDDING_MODEL_NAME,
    searchAliasKey: 'settings.dependencies.localModels.embedding.name',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3-embedding-0.6b',
    sources: ['onnx-community/Qwen3-Embedding-0.6B-ONNX']
  },
  'pp-ocrv6-medium': {
    icon: <ScanText className="size-4" />,
    name: 'PP-OCRv6 medium',
    searchAliasKey: 'settings.dependencies.localModels.ocr.name',
    logo: providerIconRef('paddleocr'),
    summaryKey: 'settings.dependencies.localModels.summary.pp-ocrv6-medium',
    sources: ['PaddlePaddle/PP-OCRv6_medium_det_onnx', 'PaddlePaddle/PP-OCRv6_medium_rec_onnx']
  }
} as const satisfies Record<
  string,
  {
    icon: ReactNode
    /** Only when the model's id does not resolve to its vendor's logo. */
    logo?: IconRef
    nameKey?: string
    searchAliasKey?: string
    name?: string
    summaryKey?: string
    sources: readonly string[]
  }
>

const EMPTY_CATALOG: ListedModel[] = []
type BuiltinCard = (typeof MODEL_CARDS)[keyof typeof MODEL_CARDS]

function builtinCardFor(id: LocalModelBundleId): BuiltinCard | undefined {
  return Object.hasOwn(MODEL_CARDS, id) ? (MODEL_CARDS as Partial<Record<string, BuiltinCard>>)[id] : undefined
}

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

  const currentNotice =
    localModel.status === 'ready' && localModel.missingAccelerator
      ? 'missingAccelerator'
      : notice === 'modelUnavailable' && localModel.status !== 'ready'
        ? null
        : notice
  return {
    ...localModel,
    enable,
    cancel: () => {
      deploying.current?.abort()
      return localModel.cancel()
    },
    notice:
      localModel.errorCode === 'insufficient_disk'
        ? 'insufficientDisk'
        : (currentNotice ??
          (localModel.status === 'error'
            ? localModel.errorCode === 'incomplete_cache'
              ? localModel.keptBytes
                ? 'partial'
                : 'incompleteCache'
              : 'downloadFailed'
            : localModel.hintCode === 'missing_shared_runtime'
              ? 'missingRuntime'
              : localModel.status === 'not_downloaded' && localModel.keptBytes
                ? 'partial'
                : null)),
    download
  }
}

function useModelRows(models: ListedModel[]) {
  const { t, i18n } = useTranslation()
  const language = i18n?.language ?? 'en-US'
  return useMemo(
    () =>
      models.map((model) => {
        const { id, display } = model
        const card = model.task === 'llm' ? undefined : builtinCardFor(id)
        const title = card
          ? 'name' in card
            ? card.name
            : t(card.nameKey)
          : (resolveLocalizedText(display?.name, language) ?? id)
        const suffix = display?.quant && ` ${display.quant}`
        const name = suffix && title.endsWith(suffix) ? title.slice(0, -suffix.length) : title
        // Only use bundled translations when the catalog lacks the current language.
        const summaryKey = `settings.dependencies.localModels.summary.${id}`
        const summary = card
          ? t(card.summaryKey)
          : resolveLocalizedText(display?.summary, language, i18n?.exists(summaryKey) ? t(summaryKey) : undefined)
        const search = [
          id,
          name,
          card && 'searchAliasKey' in card ? t(card.searchAliasKey) : '',
          display?.vendor,
          display?.quant,
          summary
        ]
          .join(' ')
          .toLowerCase()
        return { ...model, card, name, summary, search, normalizedSearch: normalizeSearchText(search) }
      }),
    [models, language, t, i18n]
  )
}

type ModelEntry = ReturnType<typeof useModelRows>[number]

const ModelLogo: FC<Pick<ModelEntry, 'id' | 'name' | 'card'>> = ({ id, name, card }) => {
  const Icon = useIcon((card && 'logo' in card ? card.logo : undefined) ?? getModelLogoRef({ id, name }))
  if (Icon) return <Icon.Avatar size={32} className="rounded-lg" />
  return (
    <div className="flex size-8 items-center justify-center rounded-lg bg-muted text-muted-foreground">
      {card?.icon ?? <MessageSquareText className="size-4" />}
    </div>
  )
}

const FitBadge: FC<{ fit: LocalChatModelFit }> = ({ fit }) => {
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

type Residency = OutputFor<'local_model.get_loaded_models'>
interface ModelRowProps extends ModelEntry {
  state?: NonNullable<Residency>['state']
  busy: boolean
  refresh: (target: 'catalog' | 'installation' | 'session') => void
  /** Shown as the row's subtitle when the group mixes capabilities. */
  showTask: boolean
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
  card,
  summary,
  state,
  busy,
  refresh,
  display,
  memory,
  showTask,
  onCreateAgent,
  onFreeSpace
}: ModelRowProps) {
  const { t } = useTranslation()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const { removing, uninstall } = useUninstallLocalModel(id, name)
  const { vendor, quant } = display ?? {}
  const sources = card?.sources ?? display?.repoLinks ?? []
  const {
    status,
    isStatusResolved,
    percent,
    runtimePercent,
    downloadPlan,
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
    enable
  } = useLocalModelRow(id, name, refresh, task === 'llm' ? onCreateAgent : undefined)
  // Uninstall updates live status before the next catalog fetch.
  const release =
    isStatusResolved && status === 'not_downloaded' && !keptBytes
      ? versions?.available
      : (versions?.installed ?? versions?.pending ?? versions?.available)
  const contextSize = memory?.contextSize ?? release?.contextSize
  const recommendedContext = memory?.suggestedContextSize
  const progress = stage === 'runtime' ? (runtimePercent ?? percent) : percent
  const isChat = task === 'llm'
  const ready = status === 'ready'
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
  const downloading = status === 'downloading'
  const retrying = status === 'error'
  const fit = isChat ? (status === 'unsupported' ? 'not_recommended' : (memory?.fit ?? 'unverified')) : null
  const applyContext = async () => {
    try {
      await ipcApi.request('local_model.set_chat_settings', { id, settings: { contextSize: recommendedContext } })
      refresh('catalog')
    } catch {
      toast.error(t('common.save_failed'))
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
  const subtitle = vendor ?? (showTask ? t(GROUP_TITLE_KEYS[task]) : null)

  // Before the first status scan reports what is missing, the catalog size is the best estimate.
  const pendingBytes = remainingDownloadBytes ?? weightBytes
  const sizeText = ready
    ? weightBytes !== undefined &&
      t('settings.dependencies.localModels.occupied', { size: formatFileSize(weightBytes) })
    : pendingBytes !== undefined &&
      pendingBytes > 0 &&
      t('settings.dependencies.localModels.remainingDownload', { size: formatFileSize(pendingBytes) })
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
        {versions?.installed?.runtimeVersion && <span>· Ryzen v{versions.installed.runtimeVersion}</span>}
        {sizeText && <span className="truncate text-muted-foreground">· {sizeText}</span>}
      </span>
    )
  } else {
    const facts = [sizeText, memoryText].filter(Boolean)
    if (facts.length > 0) {
      statusLine = <span className="block truncate text-muted-foreground">{facts.join(' · ')}</span>
    }
  }

  let action: ReactNode = null
  if (notice) {
    const resolve = () => {
      if (notice === 'insufficientDisk') onFreeSpace()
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
        {(notice === 'missingRuntime' || notice === 'partial') && <Download className="size-3.5" />}
        {t(CARD_NOTICES[notice].actionKey)}
      </Button>
    )
  } else if (!ready || isChat) {
    action = (
      <Button
        type="button"
        variant="outline"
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
  }

  return (
    <>
      <SettingRow
        id={id === 'funasr-nano-int8' ? 'voice-resources' : id}
        role="listitem"
        className={cn(
          'scroll-mt-6 flex-nowrap items-start gap-x-3 py-3.5',
          fit === 'not_recommended' && !ready && '[&_[data-dim]]:opacity-60'
        )}>
        <div className="relative mt-0.5 shrink-0" data-dim>
          <ModelLogo id={id} name={name} card={card} />
          {ready && (
            <span className="absolute -right-0.5 -bottom-0.5 flex size-3.5 items-center justify-center rounded-full bg-success text-white ring-2 ring-background">
              <Check className="size-2.5 text-current" strokeWidth={3.5} aria-hidden="true" />
            </span>
          )}
        </div>

        <div className="min-w-0 flex-1 space-y-1" data-dim>
          <SettingRowTitle className="gap-x-2 gap-y-1 font-medium">
            <span className="min-w-0 truncate">{name}</span>
            {subtitle && <span className="truncate font-normal text-muted-foreground text-xs">{subtitle}</span>}
            {quant && <span className="shrink-0 font-mono font-normal text-[11px] text-muted-foreground">{quant}</span>}
            {release && contextSize !== undefined && (
              <span className="inline-flex shrink-0 items-center gap-1">
                <Tooltip title={t('models.selection.context_window', { count: contextSize })} asChild>
                  <span className="mr-1 text-xs font-normal text-muted-foreground tabular-nums">
                    {contextSize % 1024 === 0 ? `${contextSize / 1024}K` : contextSize}
                  </span>
                </Tooltip>
                {getModelDisplayCapabilityTags(release).map((tag) => (
                  <ModelTag key={tag} tag={tag} size={12} showTooltip />
                ))}
              </span>
            )}
            {fit && (!ready || fit === 'not_recommended') && <FitBadge fit={fit} />}
          </SettingRowTitle>

          {summary && <p className="line-clamp-2 text-muted-foreground text-xs leading-5">{summary}</p>}

          {release && memory?.backend && status !== 'unsupported' && (
            <Popover>
              <PopoverTrigger asChild>
                <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs text-muted-foreground">
                  {release.engine === 'mlx'
                    ? 'MLX'
                    : release.engine === 'ryzen-hybrid-bridge'
                      ? 'Ryzen Hybrid Bridge'
                      : 'llama.cpp'}{' '}
                  · {backends[memory.backend]}
                  <CircleHelp className="size-3.5" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-72 text-xs">
                <dl className="space-y-2 tabular-nums">
                  <div className="flex justify-between gap-2">
                    <dt>{t('settings.dependencies.localModels.mode.label')}</dt>
                    <dd>{t(localMemoryModeKeys[memory.mode ?? 'balanced'].label)}</dd>
                  </div>
                  {memory.bytes !== undefined && (
                    <div className="flex justify-between gap-2">
                      <dt>{t('settings.dependencies.localModels.plan.memory')}</dt>
                      <dd>
                        {formatFileSize(memory.bytes)}
                        {memory.budgetBytes !== undefined && ' / ' + formatFileSize(memory.budgetBytes)}
                      </dd>
                    </div>
                  )}
                  {memory.slots && (
                    <div className="flex justify-between gap-2">
                      <dt>{t('settings.dependencies.localModels.plan.slots')}</dt>
                      <dd>{memory.slots}</dd>
                    </div>
                  )}
                  {downloadPlan &&
                    Object.entries(downloadPlan).map(
                      ([part, size]) =>
                        size > 0 && (
                          <div className="flex justify-between gap-2" key={part}>
                            <dt>{t(DOWNLOAD_PART_KEYS[part as DownloadPart])}</dt>
                            <dd>{formatFileSize(size)}</dd>
                          </div>
                        )
                    )}
                </dl>
              </PopoverContent>
            </Popover>
          )}
          {recommendedContext && !downloading && status !== 'unsupported' && (
            <Button type="button" variant="link" size="sm" className="ml-2 h-auto p-0 text-xs" onClick={applyContext}>
              {t('settings.dependencies.localModels.plan.shorten', { size: recommendedContext / 1024 })}
            </Button>
          )}
          {downloading ? (
            <div className="mt-1.5 max-w-md space-y-1.5 text-xs">
              <Progress value={progress} className="h-1.5" />
              <div className="flex justify-between gap-2 text-muted-foreground tabular-nums">
                <span className="truncate">
                  {t(stage ? DOWNLOAD_STAGE_KEYS[stage] : 'settings.dependencies.localModels.status.downloading')}
                  {(stage === 'weights' || (stage === 'runtime' && runtimePercent !== undefined)) && source && (
                    <span> · {source}</span>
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
                  {progress}%
                </span>
              </div>
            </div>
          ) : (
            statusLine && (
              <div className="text-xs leading-5 tabular-nums">
                {statusLine}
                {notice === 'downloadFailed' &&
                  errorDetail?.attempts.map(({ url, reason }) => (
                    <span key={url} className="block font-mono break-all text-muted-foreground">
                      {reason} · {url}
                    </span>
                  ))}
              </div>
            )
          )}
        </div>

        <div className="ml-auto flex shrink-0 items-center justify-end gap-1.5 self-center">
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
          {(ready || isChat || sources.length > 0) && (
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
                  <DropdownMenuItem
                    disabled={busy || pending}
                    onSelect={() => void manage('local_model.update_runtime')}>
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
                      <span className="text-muted-foreground text-xs">{formatFileSize(updateBytes)}</span>
                    )}
                  </DropdownMenuItem>
                )}
                {sources.length > 0 && (
                  <>
                    <DropdownMenuLabel className="font-normal text-muted-foreground text-xs">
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
                {ready && (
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
        </div>
      </SettingRow>
      <SettingDivider aria-hidden="true" className={rowDividerClassName} />
    </>
  )
})

/**
 * Local model download rows, one per installable bundle as reported by the registry.
 * Language models come first; each remaining task renders in its own group.
 */
const LocalModelsSection: FC = () => {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [agentModel, setAgentModel] = useState<UniqueModelId | null>(null)
  const agentCreated = useRef(false)
  const { data, error, isLoading, reload, refreshInstallation } = useLocalModelCatalog()
  const { data: residency, mutate: refreshSession } = useLocalModelResidency()
  const host = data?.host
  const models = useModelRows(data?.models ?? EMPTY_CATALOG)
  const refresh = useCallback<ModelRowProps['refresh']>(
    (target) => {
      if (target === 'catalog') return void reload()
      if (target === 'installation') refreshInstallation()
      void refreshSession()
    },
    [reload, refreshInstallation, refreshSession]
  )
  const [tab, setTab] = useState<CategoryTab>('all')
  const [query, setQuery] = useState('')
  const [showIncompatible, setShowIncompatible] = useState(false)
  const statuses = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([snapshots]) =>
    Object.fromEntries(models.map(({ id }) => [id, snapshots?.[id]?.status ?? 'not_downloaded']))
  )
  const available = useMemo(() => rankCatalog(models, statuses), [models, statuses])
  const { categories, activeTab, byCategory, count, sections, hiddenCount, showReveal, empty, firstDownloaded } =
    useMemo(
      () => filterCatalog(available, statuses, tab, query, showIncompatible, host?.gpuVendor),
      [available, statuses, tab, query, showIncompatible, host?.gpuVendor]
    )
  const unsupported = models.length > 0 && available.length === 0

  const onCreateAgent = useCallback(
    (modelId: UniqueModelId, name: string) => {
      if (agentModel) {
        toast.success(t('settings.dependencies.localModels.toast.readyToUse', { name }))
        return
      }
      agentCreated.current = false
      setAgentModel(modelId)
    },
    [agentModel, t]
  )
  const onFreeSpace = useCallback(() => {
    setTab('all')
    setQuery('')
    if (!firstDownloaded) return
    const targetId = firstDownloaded === 'funasr-nano-int8' ? 'voice-resources' : firstDownloaded
    requestAnimationFrame(() =>
      document.getElementById(targetId)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    )
  }, [firstDownloaded])
  const renderRows = (list: ModelEntry[]) =>
    list.map((model) => (
      <ModelRow
        key={model.id}
        {...model}
        state={residency?.id === model.id ? residency.state : undefined}
        busy={model.task === 'llm' && (residency?.state === 'loading' || residency?.state === 'running')}
        refresh={refresh}
        showTask={activeTab === 'audio'}
        onCreateAgent={onCreateAgent}
        onFreeSpace={onFreeSpace}
      />
    ))

  const revealRow = showReveal && (
    <div className="flex items-center justify-center gap-2 py-3 text-muted-foreground text-xs">
      {hiddenCount > 0 && (
        <span>{t('settings.dependencies.localModels.hiddenIncompatible', { count: hiddenCount })}</span>
      )}
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto p-0 text-link text-xs"
        onClick={() => setShowIncompatible((value) => !value)}>
        {t(
          hiddenCount > 0
            ? 'settings.dependencies.localModels.showIncompatible'
            : 'settings.dependencies.localModels.hideIncompatible'
        )}
      </Button>
    </div>
  )

  return (
    <div className="min-w-0">
      <SettingsPageHeader
        title={t('settings.dependencies.localModels.title')}
        help={t('settings.dependencies.localModels.description')}
        action={host && !unsupported ? <MachineButton host={host} session={residency?.session} /> : null}
        actionLayout="toolbar"
      />
      {error && (
        <div role="alert" className="flex items-center gap-2 px-4 py-2">
          {t('common.error')}
          <Button variant="outline" size="sm" onClick={() => void reload()}>
            {t('common.retry')}
          </Button>
        </div>
      )}
      {isLoading && !data ? (
        <div aria-busy="true" className="min-w-0">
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
        </div>
      ) : !data ? null : unsupported ? (
        <SettingGroup variant="plain" className={standaloneGroupClassName}>
          <SettingDivider aria-hidden="true" className={rowDividerClassName} />
          <p role="status" className="py-8 text-center text-muted-foreground text-sm">
            {t('settings.dependencies.localModels.unsupported')}
          </p>
          <SettingDivider aria-hidden="true" className={rowDividerClassName} />
        </SettingGroup>
      ) : (
        <>
          <div className="mb-5 flex flex-wrap items-center gap-2 px-4">
            <SegmentedControl<CategoryTab>
              size="sm"
              value={activeTab}
              onValueChange={setTab}
              options={[
                {
                  value: 'all',
                  label: (
                    <>
                      {t('common.all')}
                      <span className="ml-1 text-foreground-tertiary tabular-nums">{count}</span>
                    </>
                  )
                },
                ...categories.map((category) => ({
                  value: category,
                  label: (
                    <>
                      {t(CATEGORY_LABEL_KEYS[category])}
                      <span className="ml-1 text-foreground-tertiary tabular-nums">
                        {byCategory[category]?.length ?? 0}
                      </span>
                    </>
                  )
                }))
              ]}
            />
            <InputGroup className="ml-auto h-8 w-56 max-w-full min-w-0">
              <InputGroupAddon>
                <Search className="size-3.5" aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                value={query}
                placeholder={t('models.search.placeholder')}
                aria-label={t('models.search.placeholder')}
                onChange={(event) => setQuery(event.target.value)}
              />
            </InputGroup>
          </div>
          {empty ? (
            <SettingGroup variant="plain" className={standaloneGroupClassName}>
              <SettingDivider aria-hidden="true" className={rowDividerClassName} />
              <p className="py-10 text-center text-muted-foreground text-sm">
                {t('settings.dependencies.localModels.noMatches')}
              </p>
              <SettingDivider aria-hidden="true" className={rowDividerClassName} />
            </SettingGroup>
          ) : (
            <div>
              {sections.map((section) => {
                const showReveal = section.key === 'llm' && Boolean(revealRow)
                if (section.models.length === 0 && !showReveal) return null
                return (
                  <SettingGroup key={section.key} variant="plain" className={flatGroupClassName}>
                    {section.title && (
                      <h3 className="mb-2 font-semibold text-foreground text-sm leading-5">{t(section.title)}</h3>
                    )}
                    <SettingDivider aria-hidden="true" className={rowDividerClassName} />
                    {section.models.length > 0 && <div role="list">{renderRows(section.models)}</div>}
                    {showReveal && (
                      <>
                        {revealRow}
                        <SettingDivider aria-hidden="true" className={rowDividerClassName} />
                      </>
                    )}
                  </SettingGroup>
                )
              })}
            </div>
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
          onStartConversation={async (agentId) => {
            await navigate({ to: '/app/agents', search: { agentId } })
          }}
        />
      )}
    </div>
  )
}

export default LocalModelsSection
