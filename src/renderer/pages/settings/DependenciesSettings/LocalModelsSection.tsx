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
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { ModelTask } from '@cherrystudio/provider-registry'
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
import { type IconRef, modelIconRef, providerIconRef, useIcon } from '@cherrystudio/ui/icons'
import { dataApiService } from '@data/DataApiService'
import { useSharedCacheValue } from '@data/hooks/useCache'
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
import { useLocalModel } from '@renderer/hooks/useLocalModel'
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
  LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY,
  LOCAL_MODEL_STATUS_CACHE_KEY,
  type LocalChatModelFit,
  type LocalModelBundleId,
  type LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'
import type { UniqueModelId } from '@shared/data/types/model'
import type { OutputFor } from '@shared/ipc/types'

import { useUninstallLocalModel } from '../useUninstallLocalModel'
import { backends, MachineButton } from './MachineButton'

const logger = loggerService.withContext('LocalModelsSection')

const flatGroupClassName = cn(settingsFlatGroupClassName, 'first:mt-0')
const standaloneGroupClassName = cn(settingsFlatGroupClassName, 'mt-0')
const rowDividerClassName = 'my-0 border-t-0 bg-border/70'

const GROUP_TITLE_KEYS = {
  embedding: 'settings.dependencies.localModels.group.embedding',
  ocr: 'settings.dependencies.localModels.group.ocr',
  asr: 'settings.dependencies.localModels.group.asr',
  tts: 'settings.dependencies.localModels.group.tts',
  llm: 'settings.dependencies.localModels.group.llm'
} as const satisfies Record<ModelTask, string>

const SECTION_ORDER: readonly ModelTask[] = ['llm', 'embedding', 'ocr', 'asr', 'tts']

/** The page's tabs: speech recognition and synthesis share one audio tab. */
const CATEGORY_LABEL_KEYS = {
  llm: 'settings.dependencies.localModels.category.llm',
  embedding: 'settings.dependencies.localModels.category.embedding',
  ocr: 'settings.dependencies.localModels.category.ocr',
  audio: 'settings.dependencies.localModels.category.audio'
} as const
type Category = keyof typeof CATEGORY_LABEL_KEYS
const categoryOf = (task: ModelTask): Category => (task === 'asr' || task === 'tts' ? 'audio' : task)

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

/** Display metadata belongs to the installed model, not its task. */
const MODEL_CARDS = {
  'qwen3-asr-1.7b-8bit': {
    icon: <Mic className="size-4" />,
    nameKey: 'settings.voice.model.qwen3_asr',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3-asr-1.7b-8bit',
    sources: ['Qwen/Qwen3-ASR-1.7B-hf']
  },
  'lfm2.5-1.2b-q4_k_m': {
    icon: <MessageSquareText className="size-4" />,
    name: 'LFM2.5-1.2B-Instruct',
    vendor: 'Liquid AI',
    logo: modelIconRef('liquid'),
    quant: 'Q4_K_M',
    summaryKey: 'settings.dependencies.localModels.summary.lfm2.5-1.2b-q4_k_m',
    sources: ['LiquidAI/LFM2.5-1.2B-Instruct-GGUF']
  },
  'gemma-4-e4b-it-q4_0': {
    icon: <MessageSquareText className="size-4" />,
    name: 'Gemma 4 E4B IT',
    vendor: 'Google',
    quant: 'Q4_0',
    summaryKey: 'settings.dependencies.localModels.summary.gemma-4-e4b-it-q4_0',
    sources: ['ggml-org/gemma-4-E4B-it-GGUF']
  },
  'gpt-oss-20b-mxfp4': {
    icon: <MessageSquareText className="size-4" />,
    name: 'gpt-oss-20b',
    vendor: 'OpenAI',
    quant: 'MXFP4',
    summaryKey: 'settings.dependencies.localModels.summary.gpt-oss-20b-mxfp4',
    sources: ['ggml-org/gpt-oss-20b-GGUF']
  },
  'qwen3.8-flash-next-iq4_nl': {
    icon: <MessageSquareText className="size-4" />,
    name: 'Qwen3.8-Flash-Next',
    vendor: 'Qwen',
    quant: 'IQ4_NL',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.8-flash-next-iq4_nl',
    sources: ['ggml-org/Qwen3.8-Flash-Next-GGUF']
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
  },
  'qwen3.5-4b-q4_k_m': {
    icon: <MessageSquareText className="size-4" />,
    name: 'Qwen3.5 4B',
    vendor: 'Qwen',
    quant: 'Q4_K_M',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.5-4b-q4_k_m',
    sources: ['unsloth/Qwen3.5-4B-GGUF']
  },
  'qwen3.5-9b-q4_k_m': {
    icon: <MessageSquareText className="size-4" />,
    name: 'Qwen3.5 9B',
    vendor: 'Qwen',
    quant: 'Q4_K_M',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.5-9b-q4_k_m',
    sources: ['unsloth/Qwen3.5-9B-GGUF']
  },
  'qwen3.5-4b-q4_0': {
    icon: <MessageSquareText className="size-4" />,
    name: 'Qwen3.5 4B',
    vendor: 'Qwen',
    quant: 'Q4_0',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.5-4b-q4_0',
    sources: ['unsloth/Qwen3.5-4B-GGUF']
  },
  'qwen3.5-9b-q4_0': {
    icon: <MessageSquareText className="size-4" />,
    name: 'Qwen3.5 9B',
    vendor: 'Qwen',
    quant: 'Q4_0',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.5-9b-q4_0',
    sources: ['unsloth/Qwen3.5-9B-GGUF']
  },
  'qwen3.6-35b-a3b-iq4_xs': {
    icon: <MessageSquareText className="size-4" />,
    name: 'Qwen3.6 35B A3B',
    vendor: 'Qwen',
    quant: 'IQ4_XS',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.6-35b-a3b-iq4_xs',
    sources: ['unsloth/Qwen3.6-35B-A3B-GGUF']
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
    vendor?: string
    quant?: string
    summaryKey?: string
    sources: readonly string[]
  }
>

type ListedModels = OutputFor<'local_model.list'>
type ListedModel = ListedModels['models'][number]
type Host = ListedModels['host']
type CategoryTab = 'all' | Category
type BuiltinCard = (typeof MODEL_CARDS)[keyof typeof MODEL_CARDS]

function builtinCardFor(id: LocalModelBundleId): BuiltinCard | undefined {
  return Object.hasOwn(MODEL_CARDS, id) ? (MODEL_CARDS as Partial<Record<string, BuiltinCard>>)[id] : undefined
}

function normalizeSearchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[-_\s]+/g, ' ')
    .trim()
}

function resolveLocalizedText(
  value: string | Record<string, string> | undefined,
  language: string
): string | undefined {
  if (typeof value === 'string') return value
  if (!value) return undefined
  const lower = language.toLowerCase()
  const prefix = lower.split(/[-_]/)[0]
  const exact = Object.entries(value).find(([key]) => key.toLowerCase() === lower)?.[1]
  if (exact) return exact
  const prefixed = prefix ? Object.entries(value).find(([key]) => key.toLowerCase().startsWith(prefix))?.[1] : undefined
  return prefixed ?? value['zh-CN'] ?? value['en-US'] ?? Object.values(value)[0]
}

/**
 * Settings-specific notice state layered over the shared local-model lifecycle.
 */
function useLocalModelRow(id: LocalModelBundleId, name: string, onCreateAgent?: (modelId: UniqueModelId) => void) {
  const { t } = useTranslation()
  const localModel = useLocalModel(id)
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
      if (model?.isEnabled && provider?.isEnabled) onCreateAgent(modelId)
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

function useDisplayName() {
  const { t, i18n } = useTranslation()
  return (id: LocalModelBundleId, display?: ListedModel['display']) => {
    const card = builtinCardFor(id)
    if (card) return 'name' in card ? card.name : t(card.nameKey)
    return resolveLocalizedText(display?.name, i18n?.language ?? 'en-US') ?? id
  }
}

const ModelLogo: FC<{ id: LocalModelBundleId; name: string }> = ({ id, name }) => {
  const card = builtinCardFor(id)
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

interface ModelRowProps extends ListedModel {
  /** Shown as the row's subtitle when the group mixes capabilities. */
  showTask: boolean
  onCreateAgent: (modelId: UniqueModelId) => void
  onRefresh: () => void
  onFreeSpace: () => void
}

const ModelRow: FC<ModelRowProps> = ({
  id,
  task,
  weightBytes,
  updateBytes,
  versions,
  display,
  memory,
  showTask,
  onCreateAgent,
  onRefresh,
  onFreeSpace
}) => {
  const { t, i18n } = useTranslation()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const card = builtinCardFor(id)
  const name = useDisplayName()(id, display)
  const { removing, uninstall } = useUninstallLocalModel(id, name)
  const vendor = (card && 'vendor' in card ? card.vendor : undefined) ?? display?.vendor
  const quant = (card && 'quant' in card ? card.quant : undefined) ?? display?.quant
  const summary =
    card && 'summaryKey' in card
      ? t(card.summaryKey)
      : resolveLocalizedText(display?.summary, i18n?.language ?? 'en-US')
  const sources = card ? card.sources : (display?.repoLinks ?? [])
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
  } = useLocalModelRow(id, name, task === 'llm' ? onCreateAgent : undefined)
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
  const downloading = status === 'downloading'
  const retrying = status === 'error'
  const fit = isChat ? (status === 'unsupported' ? 'not_recommended' : (memory?.fit ?? 'unverified')) : null
  const applyContext = async () => {
    try {
      await ipcApi.request('local_model.set_chat_settings', { id, settings: { contextSize: recommendedContext } })
      onRefresh()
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
      onRefresh()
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
        <span className="text-success-subtle-foreground">{t('settings.dependencies.localModels.status.ready')}</span>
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
          <ModelLogo id={id} name={name} />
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
                  {release.engine === 'mlx' ? 'MLX' : 'llama.cpp'} · {backends[memory.backend]}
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
                  {stage === 'weights' && source && <span> · {source}</span>}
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
                      variant="destructive"
                      onSelect={() => void uninstall({ speechRecognition: task === 'asr' })}>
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
                onRefresh()
              }}
            />
          )}
        </div>
      </SettingRow>
      <SettingDivider aria-hidden="true" className={rowDividerClassName} />
    </>
  )
}

/**
 * Local model download rows, one per installable bundle as reported by the registry.
 * Language models come first; each remaining task renders in its own group.
 */
const LocalModelsSection: FC = () => {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const displayName = useDisplayName()
  const [agentModel, setAgentModel] = useState<UniqueModelId | null>(null)
  const agentCreated = useRef(false)
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [models, setModels] = useState<ListedModel[]>([])
  const [host, setHost] = useState<Host>()
  const [tab, setTab] = useState<CategoryTab>('all')
  const [query, setQuery] = useState('')
  const [showIncompatible, setShowIncompatible] = useState(false)
  const snapshots = useSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)
  const registryRevision = useSharedCacheValue(LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY) ?? 0
  const statusOf = (id: LocalModelBundleId) => snapshots?.[id]?.status ?? 'not_downloaded'

  useEffect(() => {
    let mounted = true
    void ipcApi
      .request('local_model.list')
      .then((result) => {
        if (!mounted) return
        setModels(result.models)
        setHost(result.host)
        // Hidden cards still need a fresh status for the filters and counts.
        for (const { id } of result.models) void ipcApi.request('local_model.get_status', { id }).catch(() => {})
      })
      .catch((error) => logger.warn('Failed to list local models', error as Error))
      .finally(() => {
        if (mounted) setLoading(false)
      })
    return () => {
      mounted = false
    }
  }, [registryRevision, revision])

  const unsupported =
    models.length > 0 && models.every((model) => model.task !== 'llm' && statusOf(model.id) === 'unsupported')
  const isDownloaded = (model: ListedModel) => statusOf(model.id) === 'ready'
  const available = models
    .filter((model) => model.task === 'llm' || statusOf(model.id) !== 'unsupported')
    .sort((a, b) => {
      const aDownloaded = Number(isDownloaded(a))
      const bDownloaded = Number(isDownloaded(b))
      if (aDownloaded !== bDownloaded) return bDownloaded - aDownloaded
      const aPriority = a.priority ?? Infinity
      const bPriority = b.priority ?? Infinity
      if (aPriority !== bPriority) return aPriority - bPriority
      const fit = Number(b.memory?.fit === 'recommended') - Number(a.memory?.fit === 'recommended')
      if (fit) return fit
      return (a.weightBytes ?? Infinity) - (b.weightBytes ?? Infinity)
    })
  // Language models come first: they are what most people open this page for.
  const categories = (Object.keys(CATEGORY_LABEL_KEYS) as Category[]).filter((category) =>
    available.some((model) => categoryOf(model.task) === category)
  )
  const activeTab = tab === 'all' || categories.includes(tab) ? tab : 'all'
  const rawQuery = query.trim().toLowerCase()
  const normalizedQuery = normalizeSearchText(rawQuery)
  // Vendor-tuned builds stay hidden on unmatched hosts unless downloaded or searched explicitly.
  const scoped = rawQuery
    ? available
    : available.filter(
        (model) => model.task !== 'llm' || !model.tunedFor || model.tunedFor === host?.gpuVendor || isDownloaded(model)
      )
  const inTab = scoped.filter((model) => activeTab === 'all' || categoryOf(model.task) === activeTab)
  const incompatible = (model: ListedModel) =>
    model.task === 'llm' &&
    !isDownloaded(model) &&
    (statusOf(model.id) === 'unsupported' || model.memory?.fit === 'not_recommended')
  const matchesQuery = (model: ListedModel) => {
    if (!rawQuery) return true
    const card = builtinCardFor(model.id)
    const haystack = [
      model.id,
      displayName(model.id, model.display),
      card && 'searchAliasKey' in card ? t(card.searchAliasKey) : '',
      (card && 'vendor' in card ? card.vendor : undefined) ?? model.display?.vendor ?? '',
      (card && 'quant' in card ? card.quant : undefined) ?? model.display?.quant ?? '',
      card && 'summaryKey' in card
        ? t(card.summaryKey)
        : (resolveLocalizedText(model.display?.summary, i18n?.language ?? 'en-US') ?? '')
    ].join(' ')
    return (
      haystack.toLowerCase().includes(rawQuery) ||
      (normalizedQuery.length > 0 && normalizeSearchText(haystack).includes(normalizedQuery))
    )
  }
  const filtered = inTab.filter(matchesQuery)
  // Searching is an explicit ask, so it never hides incompatible models.
  const hidesIncompatible = !showIncompatible && !rawQuery
  const hiddenCount = hidesIncompatible ? filtered.filter(incompatible).length : 0
  const visible = hidesIncompatible ? filtered.filter((model) => !incompatible(model)) : filtered
  const anyIncompatible = filtered.some(incompatible)

  const renderRows = (list: ListedModel[]) =>
    list.map((model) => (
      <ModelRow
        key={model.id}
        {...model}
        showTask={activeTab === 'audio'}
        onCreateAgent={(modelId) => {
          // One wizard at a time: a download finishing meanwhile only reports that it is ready.
          if (agentModel) {
            toast.success(
              t('settings.dependencies.localModels.toast.readyToUse', {
                name: displayName(model.id, model.display)
              })
            )
            return
          }
          agentCreated.current = false
          setAgentModel(modelId)
        }}
        onRefresh={() => setRevision((value) => value + 1)}
        onFreeSpace={() => {
          setTab('all')
          setQuery('')
          const firstDownloaded = available.find(isDownloaded)
          if (firstDownloaded) {
            const targetId = firstDownloaded.id === 'funasr-nano-int8' ? 'voice-resources' : firstDownloaded.id
            requestAnimationFrame(() => {
              document.getElementById(targetId)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
            })
          }
        }}
      />
    ))

  const revealRow = (hiddenCount > 0 || (showIncompatible && anyIncompatible && !normalizedQuery)) && (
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

  const sections =
    activeTab === 'all'
      ? SECTION_ORDER.map((task) => ({
          key: task,
          title: t(GROUP_TITLE_KEYS[task]),
          models: visible.filter((model) => model.task === task)
        }))
      : [{ key: activeTab, title: null, models: visible }]

  return (
    <div className="min-w-0">
      <SettingsPageHeader
        title={t('settings.dependencies.localModels.title')}
        help={t('settings.dependencies.localModels.description')}
        action={host && !unsupported ? <MachineButton host={host} /> : null}
        actionLayout="toolbar"
      />
      {loading ? (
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
      ) : unsupported ? (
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
                      <span className="ml-1 text-foreground-tertiary tabular-nums">{scoped.length}</span>
                    </>
                  )
                },
                ...categories.map((category) => ({
                  value: category,
                  label: (
                    <>
                      {t(CATEGORY_LABEL_KEYS[category])}
                      <span className="ml-1 text-foreground-tertiary tabular-nums">
                        {scoped.filter((model) => categoryOf(model.task) === category).length}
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
          {visible.length === 0 && hiddenCount === 0 ? (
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
                      <h3 className="mb-2 font-semibold text-foreground text-sm leading-5">{section.title}</h3>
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
                    name: displayName(bundle.id, bundle.display)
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
