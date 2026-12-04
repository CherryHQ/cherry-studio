import { useNavigate } from '@tanstack/react-router'
import {
  type LucideIcon,
  Boxes,
  Check,
  ChevronDown,
  CircleAlert,
  CircleHelp,
  Cpu,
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
  Volume2,
  X
} from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Progress,
  SegmentedControl,
  Switch
} from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { useSharedCacheValue } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { AgentCreateDialog } from '@renderer/components/resourceCatalog/dialogs/AgentCreateDialog'
import { SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { ipcApi } from '@renderer/ipc'
import { LocalModelSettingsDrawer } from '@renderer/pages/settings/ProviderSettings'
import { formatFileSize } from '@renderer/utils/file'
import { cn } from '@renderer/utils/style'
import { LOCAL_LLM_PROVIDER_ID, localLlmUniqueModelId } from '@shared/data/presets/localLlm'
import {
  LOCAL_MODEL_CAPABILITIES,
  LOCAL_MODEL_STATUS_CACHE_KEY,
  type LocalChatModelFit,
  type LocalModelBundleId,
  type LocalModelCapability
} from '@shared/data/presets/localModel'
import type { UniqueModelId } from '@shared/data/types/model'
import type { OutputFor } from '@shared/ipc/types'

const logger = loggerService.withContext('LocalModelsSection')

const GROUP_TITLE_KEYS = {
  embedding: 'settings.dependencies.localModels.group.embedding',
  ocr: 'settings.dependencies.localModels.group.ocr',
  asr: 'settings.dependencies.localModels.group.asr',
  tts: 'settings.dependencies.localModels.group.tts',
  llm: 'settings.dependencies.localModels.group.llm'
} as const satisfies Record<LocalModelCapability, string>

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

const CARD_NOTICE_KEYS = {
  modelUnavailable: 'settings.dependencies.localModels.notice.modelUnavailable',
  downloadFailed: 'settings.dependencies.localModels.notice.downloadFailed',
  insufficientDisk: 'backup.error.disk_full',
  incompleteCache: 'settings.dependencies.localModels.notice.incompleteCache',
  missingRuntime: 'settings.dependencies.localModels.notice.missingRuntime'
} as const

type CardNotice = keyof typeof CARD_NOTICE_KEYS

const BACKEND_LABELS = { metal: 'Metal', cuda: 'CUDA', vulkan: 'Vulkan', cpu: 'CPU' } as const

/** Display metadata belongs to the installed model, not its capability. */
const MODEL_CARDS = {
  'qwen3-asr-1.7b-8bit': {
    icon: <Mic className="size-5" />,
    nameKey: 'settings.voice.model.qwen3_asr',
    sources: ['Qwen/Qwen3-ASR-1.7B-hf']
  },
  'lfm2.5-1.2b-q4_k_m': {
    icon: <MessageSquareText className="size-5" />,
    name: 'LFM2.5-1.2B-Instruct',
    vendor: 'Liquid AI',
    quant: 'Q4_K_M',
    summaryKey: 'settings.dependencies.localModels.summary.lfm2.5-1.2b-q4_k_m',
    sources: ['LiquidAI/LFM2.5-1.2B-Instruct-GGUF']
  },
  'gemma-4-e4b-it-q4_0': {
    icon: <MessageSquareText className="size-5" />,
    name: 'Gemma 4 E4B IT',
    vendor: 'Google',
    quant: 'Q4_0',
    summaryKey: 'settings.dependencies.localModels.summary.gemma-4-e4b-it-q4_0',
    sources: ['ggml-org/gemma-4-E4B-it-GGUF']
  },
  'gpt-oss-20b-mxfp4': {
    icon: <MessageSquareText className="size-5" />,
    name: 'gpt-oss-20b',
    vendor: 'OpenAI',
    quant: 'MXFP4',
    summaryKey: 'settings.dependencies.localModels.summary.gpt-oss-20b-mxfp4',
    sources: ['ggml-org/gpt-oss-20b-GGUF']
  },
  'qwen3.8-flash-next-iq4_nl': {
    icon: <MessageSquareText className="size-5" />,
    name: 'Qwen3.8-Flash-Next',
    vendor: 'Qwen',
    quant: 'IQ4_NL',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.8-flash-next-iq4_nl',
    sources: ['ggml-org/Qwen3.8-Flash-Next-GGUF']
  },
  'kokoro-multi-lang-v1.1': {
    icon: <Volume2 className="size-5" />,
    nameKey: 'settings.voice.model.kokoro_tts',
    sources: ['csukuangfj/kokoro-multi-lang-v1_1']
  },
  'qwen3-tts-0.6b-customvoice-8bit': {
    icon: <Volume2 className="size-5" />,
    nameKey: 'settings.voice.model.qwen3_tts',
    sources: ['Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice']
  },
  'funasr-nano-int8': {
    icon: <Mic className="size-5" />,
    nameKey: 'settings.voice.model.funasr',
    sources: ['csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30']
  },
  'qwen3-embedding-0.6b': {
    icon: <Boxes className="size-5" />,
    nameKey: 'settings.dependencies.localModels.embedding.name',
    sources: ['onnx-community/Qwen3-Embedding-0.6B-ONNX']
  },
  'pp-ocrv6-medium': {
    icon: <ScanText className="size-5" />,
    nameKey: 'settings.dependencies.localModels.ocr.name',
    sources: ['PaddlePaddle/PP-OCRv6_medium_det_onnx', 'PaddlePaddle/PP-OCRv6_medium_rec_onnx']
  },
  'qwen3.5-4b-q4_k_m': {
    icon: <MessageSquareText className="size-5" />,
    name: 'Qwen3.5 4B',
    vendor: 'Qwen',
    quant: 'Q4_K_M',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.5-4b-q4_k_m',
    sources: ['unsloth/Qwen3.5-4B-GGUF']
  },
  'qwen3.5-9b-q4_k_m': {
    icon: <MessageSquareText className="size-5" />,
    name: 'Qwen3.5 9B',
    vendor: 'Qwen',
    quant: 'Q4_K_M',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.5-9b-q4_k_m',
    sources: ['unsloth/Qwen3.5-9B-GGUF']
  }
} as const satisfies Record<
  LocalModelBundleId,
  {
    icon: ReactNode
    nameKey?: string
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
type CapabilityTab = 'all' | LocalModelCapability
type StatusFilter = 'all' | 'downloaded' | 'notDownloaded'

/**
 * Settings-specific notice state layered over the shared local-model lifecycle.
 */
function useLocalModelCard(id: LocalModelBundleId, onCreateAgent?: (modelId: UniqueModelId) => void) {
  const localModel = useLocalModel(id)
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
      const installed =
        onCreateAgent &&
        localModel.status === 'ready' &&
        (await ipcApi.request('local_model.get_status', { id })).status === 'ready'
      if (!installed && !(await localModel.download())) return
      if (!onCreateAgent || intent.signal.aborted) return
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

  return {
    ...localModel,
    cancel: () => {
      deploying.current?.abort()
      return localModel.cancel()
    },
    notice:
      localModel.errorCode === 'insufficient_disk'
        ? 'insufficientDisk'
        : (notice ??
          (localModel.status === 'error'
            ? localModel.errorCode === 'incomplete_cache'
              ? 'incompleteCache'
              : 'downloadFailed'
            : localModel.hintCode === 'missing_shared_runtime'
              ? 'missingRuntime'
              : null)),
    download
  }
}

function useDisplayName() {
  const { t } = useTranslation()
  return (id: LocalModelBundleId) => {
    const card = MODEL_CARDS[id]
    return 'name' in card ? card.name : t(card.nameKey)
  }
}

const FitBadge: FC<{ fit: LocalChatModelFit }> = ({ fit }) => {
  const { t } = useTranslation()
  const { Icon, labelKey, variant } = FIT_BADGES[fit]
  return (
    <Badge variant={variant} className="rounded-md px-1.5 py-0 text-[11px] leading-5 font-semibold">
      {/* Two-tone glyph: the filled body at low opacity under the full-strength outline. */}
      <Icon aria-hidden="true" fill="currentColor" fillOpacity={0.25} />
      {t(labelKey)}
    </Badge>
  )
}

interface ModelCardProps extends ListedModel {
  /** Shown as the card's subtitle when the grid mixes capabilities. */
  showCapability: boolean
  onCreateAgent: (modelId: UniqueModelId) => void
  onFreeSpace: () => void
}

const ModelCard: FC<ModelCardProps> = ({
  id,
  capability,
  weightBytes,
  memory,
  showCapability,
  onCreateAgent,
  onFreeSpace
}) => {
  const { t } = useTranslation()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const { status, percent, remainingDownloadBytes, notice, download, cancel } = useLocalModelCard(
    id,
    capability === 'llm' ? onCreateAgent : undefined
  )
  const card = MODEL_CARDS[id]
  const name = useDisplayName()(id)
  const isChat = capability === 'llm'
  const ready = status === 'ready'
  const downloading = status === 'downloading'
  const retrying = status === 'error'
  const fit = isChat ? (status === 'unsupported' ? 'not_recommended' : (memory?.fit ?? 'unverified')) : null
  const subtitle = 'vendor' in card ? card.vendor : showCapability ? t(GROUP_TITLE_KEYS[capability]) : null

  const sizeText = ready
    ? weightBytes !== undefined &&
      t('settings.dependencies.localModels.occupied', { size: formatFileSize(weightBytes) })
    : remainingDownloadBytes !== undefined &&
      remainingDownloadBytes > 0 &&
      t('settings.dependencies.localModels.remainingDownload', { size: formatFileSize(remainingDownloadBytes) })
  const memoryText =
    isChat &&
    !ready &&
    memory?.bytes !== undefined &&
    t('settings.dependencies.localModels.memoryNeed', { size: formatFileSize(memory.bytes) })

  let footerStatus: ReactNode
  if (notice) {
    const Icon = notice === 'missingRuntime' ? CircleHelp : CircleAlert
    footerStatus = (
      <span
        className={cn(
          'flex min-w-0 items-center gap-1.5',
          notice === 'missingRuntime' ? 'text-info-subtle-foreground' : 'text-destructive'
        )}
        title={t(CARD_NOTICE_KEYS[notice])}>
        <Icon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="line-clamp-2">{t(CARD_NOTICE_KEYS[notice])}</span>
      </span>
    )
  } else if (ready) {
    footerStatus = (
      <span className="flex min-w-0 items-center gap-1.5">
        <Check className="size-3.5 shrink-0 text-success" aria-hidden="true" />
        <span className="text-success-subtle-foreground">{t('settings.dependencies.localModels.status.ready')}</span>
        {sizeText && <span className="truncate text-foreground-tertiary">· {sizeText}</span>}
      </span>
    )
  } else {
    const facts = [sizeText, memoryText].filter(Boolean)
    footerStatus = facts.length > 0 && <span className="truncate text-foreground-tertiary">{facts.join(' · ')}</span>
  }

  let action: ReactNode = null
  if (notice === 'insufficientDisk') {
    action = (
      <Button variant="outline" size="sm" onClick={onFreeSpace}>
        {t('settings.dependencies.localModels.freeSpace')}
      </Button>
    )
  } else if (!ready || isChat) {
    action = (
      <Button
        variant="outline"
        size="sm"
        disabled={status === 'unsupported' || (!ready && memory?.fit === 'not_recommended')}
        onClick={() => void download()}>
        {ready ? (
          <MessageSquareText className="size-3.5" />
        ) : retrying ? (
          <RefreshCw className="size-3.5" />
        ) : (
          <Download className="size-3.5" />
        )}
        {t(
          ready
            ? 'settings.dependencies.localModels.use'
            : retrying && !isChat
              ? 'common.retry'
              : 'settings.dependencies.localModels.download'
        )}
      </Button>
    )
  }

  return (
    <div
      id={id === 'funasr-nano-int8' ? 'voice-resources' : id}
      role="listitem"
      className={cn(
        'flex flex-col rounded-xl border border-border p-4 transition-colors duration-200 ease-in-out hover:border-border-strong',
        fit === 'not_recommended' && !ready && '[&_[data-dim]]:opacity-60'
      )}
      style={{ backgroundColor: 'var(--settings-group-background, var(--card))' }}>
      <div className="flex items-start gap-2.5" data-dim>
        <div className="relative shrink-0">
          <ModelAvatar
            model={{ id, name }}
            size={36}
            className="rounded-[9px]"
            fallback={
              <div className="flex size-9 items-center justify-center rounded-[9px] bg-muted text-muted-foreground">
                {card.icon}
              </div>
            }
          />
          {ready && (
            <span className="absolute -right-1 -bottom-1 flex size-3.5 items-center justify-center rounded-full bg-success text-white ring-2 ring-card">
              <Check className="size-2.5" strokeWidth={3.5} aria-hidden="true" />
            </span>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold text-foreground text-sm leading-5">{name}</div>
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-foreground-tertiary text-xs leading-5">
            {subtitle && <span className="truncate">{subtitle}</span>}
            {'quant' in card && <span className="shrink-0 font-mono text-[11px]">{card.quant}</span>}
            {fit && !ready && <FitBadge fit={fit} />}
          </div>
        </div>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="-mt-1 -mr-1 text-muted-foreground"
              aria-label={`${name} · ${t('common.more')}`}>
              <Ellipsis className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {ready && (
              <DropdownMenuItem onSelect={() => setSettingsOpen(true)}>
                <SlidersHorizontal />
                {t('common.settings')}
              </DropdownMenuItem>
            )}
            <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
              {t('settings.dependencies.localModels.sources')}
            </DropdownMenuLabel>
            {card.sources.map((source) => (
              <DropdownMenuItem key={source} asChild>
                <a href={`https://huggingface.co/${source}`} target="_blank" rel="noreferrer" title={source}>
                  <ExternalLink />
                  <span className="truncate">{source}</span>
                </a>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {settingsOpen && ready && (
          <LocalModelSettingsDrawer
            modelId={id}
            name={name}
            capability={capability}
            onClose={() => setSettingsOpen(false)}
          />
        )}
      </div>

      {'summaryKey' in card && (
        <p className="mt-2.5 line-clamp-2 text-[12.5px] text-muted-foreground leading-[1.55]" data-dim>
          {t(card.summaryKey)}
        </p>
      )}

      <div className="mt-auto flex min-h-7.5 items-center gap-2 pt-3.5 text-xs">
        {downloading ? (
          <>
            <div className="min-w-0 flex-1">
              <Progress value={percent} className="h-1" />
              <div className="mt-1.5 flex justify-between text-muted-foreground tabular-nums">
                <span>{t('settings.dependencies.localModels.status.downloading')}</span>
                <span>{percent}%</span>
              </div>
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              aria-label={t('settings.dependencies.localModels.cancel')}
              title={t('settings.dependencies.localModels.cancel')}
              onClick={() => void cancel()}>
              <X className="size-4" />
            </Button>
          </>
        ) : (
          <>
            <div className="min-w-0 flex-1 tabular-nums">{footerStatus}</div>
            {action}
          </>
        )}
      </div>
    </div>
  )
}

/** The machine the fit ratings describe; the embedding/OCR acceleration preference lives with it. */
const MachineButton: FC<{ host: Host; accelerationSupported: boolean }> = ({ host, accelerationSupported }) => {
  const { t } = useTranslation()
  const accelerationId = useId()
  const [hardwareAccelerationEnabled, setHardwareAccelerationEnabled] = usePreference(
    'feature.local_model.hardware_acceleration.enabled'
  )
  const total = formatFileSize(host.totalBytes)

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="max-w-80 gap-2 font-normal text-muted-foreground">
          <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />
          <Cpu className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{t('settings.dependencies.localModels.machine.label')}</span>
          <span className="truncate font-medium text-foreground">{host.cpu ? `${host.cpu} · ${total}` : total}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-3 text-xs">
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
          {host.cpu && (
            <>
              <dt className="text-foreground-tertiary">{t('settings.dependencies.localModels.machine.cpu')}</dt>
              <dd className="m-0 text-right text-foreground">{host.cpu}</dd>
            </>
          )}
          <dt className="text-foreground-tertiary">{t('settings.dependencies.localModels.machine.memory')}</dt>
          <dd className="m-0 text-right text-foreground">
            {t('settings.dependencies.localModels.machine.memoryValue', {
              total,
              available: formatFileSize(host.availableBytes)
            })}
          </dd>
          <dt className="text-foreground-tertiary">{t('settings.dependencies.localModels.machine.backend')}</dt>
          <dd className="m-0 text-right text-foreground">{BACKEND_LABELS[host.backend]}</dd>
        </dl>
        {accelerationSupported && (
          <div className="flex items-center justify-between gap-3 border-border-subtle border-t pt-3">
            <div className="min-w-0">
              <Label htmlFor={accelerationId} className="font-normal text-foreground text-xs">
                {t('settings.dependencies.localModels.acceleration.label')}
              </Label>
              <p className="mt-0.5 text-[11px] text-foreground-tertiary leading-4">
                {t('settings.dependencies.localModels.acceleration.description')}
              </p>
            </div>
            <Switch
              id={accelerationId}
              size="sm"
              checked={hardwareAccelerationEnabled}
              onCheckedChange={(enabled) => void setHardwareAccelerationEnabled(enabled)}
            />
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

/**
 * Local model download cards, one per installable bundle as reported by the registry. Chat
 * models come first; the rest are grouped as supporting models, each labelled with its use.
 */
const LocalModelsSection: FC = () => {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const displayName = useDisplayName()
  const [agentModel, setAgentModel] = useState<UniqueModelId | null>(null)
  const [accelerationSupported, setAccelerationSupported] = useState(false)
  const [models, setModels] = useState<ListedModel[]>([])
  const [host, setHost] = useState<Host>()
  const [tab, setTab] = useState<CapabilityTab>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [query, setQuery] = useState('')
  const [showIncompatible, setShowIncompatible] = useState(false)
  const snapshots = useSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)
  const statusOf = (id: LocalModelBundleId) => snapshots?.[id]?.status ?? 'not_downloaded'

  useEffect(() => {
    let mounted = true
    void ipcApi
      .request('local_model.get_acceleration_capability')
      .then(({ supported }) => {
        if (mounted) setAccelerationSupported(supported)
      })
      .catch((error) => logger.warn('Failed to detect local inference hardware acceleration', error as Error))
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
    return () => {
      mounted = false
    }
  }, [])

  const unsupported =
    models.length > 0 && models.every((model) => model.capability !== 'llm' && statusOf(model.id) === 'unsupported')
  const available = models
    .filter((model) => model.capability === 'llm' || statusOf(model.id) !== 'unsupported')
    .sort((a, b) => (a.weightBytes ?? Infinity) - (b.weightBytes ?? Infinity))
  // Chat comes first: it is what most people open this page for.
  const capabilities = (['llm', ...LOCAL_MODEL_CAPABILITIES.filter((c) => c !== 'llm')] as const).filter((capability) =>
    available.some((model) => model.capability === capability)
  )
  const activeTab = tab === 'all' || capabilities.includes(tab) ? tab : 'all'
  const inTab = available.filter((model) => activeTab === 'all' || model.capability === activeTab)
  const isDownloaded = (model: ListedModel) => statusOf(model.id) === 'ready'
  const incompatible = (model: ListedModel) =>
    model.capability === 'llm' &&
    !isDownloaded(model) &&
    (statusOf(model.id) === 'unsupported' || model.memory?.fit === 'not_recommended')
  const normalizedQuery = query.trim().toLowerCase()
  const matchesQuery = (model: ListedModel) => {
    if (!normalizedQuery) return true
    const card = MODEL_CARDS[model.id]
    const text = [
      displayName(model.id),
      'vendor' in card ? card.vendor : '',
      'summaryKey' in card ? t(card.summaryKey) : ''
    ]
    return text.join(' ').toLowerCase().includes(normalizedQuery)
  }
  const matchesStatus = (model: ListedModel) =>
    statusFilter === 'all' || (statusFilter === 'downloaded') === isDownloaded(model)
  const filtered = inTab.filter((model) => matchesStatus(model) && matchesQuery(model))
  // Searching or filtering by status is an explicit ask, so it never hides incompatible models.
  const hidesIncompatible = !showIncompatible && !normalizedQuery && statusFilter !== 'downloaded'
  const hiddenCount = hidesIncompatible ? filtered.filter(incompatible).length : 0
  const visible = hidesIncompatible ? filtered.filter((model) => !incompatible(model)) : filtered
  const anyIncompatible = filtered.some(incompatible)

  const statusOptions = [
    { value: 'all', label: t('settings.dependencies.localModels.filter.all'), count: inTab.length },
    {
      value: 'downloaded',
      label: t('settings.dependencies.localModels.filter.downloaded'),
      count: inTab.filter(isDownloaded).length
    },
    {
      value: 'notDownloaded',
      label: t('settings.dependencies.localModels.filter.notDownloaded'),
      count: inTab.filter((model) => !isDownloaded(model)).length
    }
  ] as const

  const renderCards = (list: ListedModel[]) =>
    list.map((model) => (
      <ModelCard
        key={model.id}
        {...model}
        showCapability={activeTab === 'all'}
        onCreateAgent={setAgentModel}
        onFreeSpace={() => {
          setTab('all')
          setStatusFilter('downloaded')
        }}
      />
    ))

  const revealRow = (hiddenCount > 0 || (showIncompatible && anyIncompatible && !normalizedQuery)) && (
    <div className="mt-2 flex items-center justify-center gap-2 py-1 text-foreground-tertiary text-xs">
      {hiddenCount > 0 && (
        <span>{t('settings.dependencies.localModels.hiddenIncompatible', { count: hiddenCount })}</span>
      )}
      <Button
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
      ? [
          { key: 'llm', title: t(GROUP_TITLE_KEYS.llm), models: visible.filter((m) => m.capability === 'llm') },
          {
            key: 'support',
            title: t('settings.dependencies.localModels.group.support'),
            models: visible.filter((m) => m.capability !== 'llm')
          }
        ]
      : [{ key: activeTab, title: null, models: visible }]

  return (
    <div className="min-w-0">
      <SettingsPageHeader
        title={t('settings.dependencies.localModels.title')}
        help={t('settings.dependencies.localModels.description')}
        action={
          host && !unsupported ? <MachineButton host={host} accelerationSupported={accelerationSupported} /> : null
        }
      />
      {unsupported ? (
        <div
          role="status"
          className="rounded-xl border border-border border-dashed px-4 py-6 text-center text-muted-foreground text-xs leading-5"
          style={{
            backgroundColor: 'var(--settings-group-background, color-mix(in srgb, var(--card) 50%, transparent))'
          }}>
          {t('settings.dependencies.localModels.unsupported')}
        </div>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <SegmentedControl<CapabilityTab>
              size="sm"
              value={activeTab}
              onValueChange={setTab}
              options={[
                {
                  value: 'all',
                  label: (
                    <>
                      {t('common.all')}
                      <span className="ml-1 text-foreground-tertiary tabular-nums">{available.length}</span>
                    </>
                  )
                },
                ...capabilities.map((capability) => ({
                  value: capability,
                  label: (
                    <>
                      {t(GROUP_TITLE_KEYS[capability])}
                      <span className="ml-1 text-foreground-tertiary tabular-nums">
                        {available.filter((model) => model.capability === capability).length}
                      </span>
                    </>
                  )
                }))
              ]}
            />
            <div className="flex-1" />
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" className="gap-1.5 font-normal">
                  {statusOptions.find((option) => option.value === statusFilter)?.label}
                  <ChevronDown className="size-3.5 text-muted-foreground" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                <DropdownMenuRadioGroup
                  value={statusFilter}
                  onValueChange={(value) => setStatusFilter(value as StatusFilter)}>
                  {statusOptions.map((option) => (
                    <DropdownMenuRadioItem key={option.value} value={option.value}>
                      <span className="flex-1">{option.label}</span>
                      <span className="text-foreground-tertiary text-xs tabular-nums">{option.count}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                {statusFilter !== 'all' && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => setStatusFilter('all')}>{t('common.all')}</DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            <InputGroup className="h-8 w-56">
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
            <p className="py-12 text-center text-muted-foreground text-sm">
              {t('settings.dependencies.localModels.noMatches')}
            </p>
          ) : (
            <div className="space-y-5">
              {sections.map(
                (section) =>
                  (section.models.length > 0 || (section.key === 'llm' && revealRow)) && (
                    <section key={section.key} className="min-w-0">
                      {section.title && (
                        <h3 className="mb-2 font-semibold text-foreground text-xs leading-5">{section.title}</h3>
                      )}
                      {section.models.length > 0 && (
                        <div role="list" className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                          {renderCards(section.models)}
                        </div>
                      )}
                      {section.key === 'llm' && revealRow}
                    </section>
                  )
              )}
            </div>
          )}
        </>
      )}
      {agentModel && (
        <AgentCreateDialog
          open
          initialModelId={agentModel}
          onOpenChange={(open) => {
            if (!open) setAgentModel(null)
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
