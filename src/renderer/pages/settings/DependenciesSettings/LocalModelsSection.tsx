import { useNavigate } from '@tanstack/react-router'
import {
  type LucideIcon,
  CircleHelp,
  CircleAlert,
  Minus,
  ThumbsUp,
  Boxes,
  Download,
  MessageSquareText,
  RefreshCw,
  ScanText,
  Mic,
  Volume2,
  Trash2,
  X
} from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, HelpTooltip, Label, Switch } from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { AgentCreateDialog } from '@renderer/components/resourceCatalog/dialogs/AgentCreateDialog'
import { SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { formatFileSize } from '@renderer/utils/file'
import { cn } from '@renderer/utils/style'
import { LOCAL_LLM_PROVIDER_ID, localLlmUniqueModelId } from '@shared/data/presets/localLlm'
import {
  LOCAL_MODEL_CAPABILITIES,
  type LocalChatModelFit,
  type LocalModelBundleId,
  type LocalModelCapability,
  type LocalModelStatus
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

const FIT_BADGES = {
  recommended: {
    Icon: ThumbsUp,
    labelKey: 'settings.dependencies.localModels.fit.recommended',
    className: 'border-success-border bg-success-subtle text-success-subtle-foreground'
  },
  runnable: {
    Icon: Minus,
    labelKey: 'settings.dependencies.localModels.fit.runnable',
    className: 'border-warning-border bg-warning-subtle text-warning-subtle-foreground'
  },
  unverified: {
    Icon: CircleHelp,
    labelKey: 'settings.dependencies.localModels.fit.unverified',
    className: 'text-muted-foreground'
  },
  not_recommended: {
    Icon: CircleAlert,
    labelKey: 'settings.dependencies.localModels.fit.not_recommended',
    className: 'border-error-border bg-error-subtle text-error-subtle-foreground'
  }
} as const satisfies Record<LocalChatModelFit, { Icon: LucideIcon; labelKey: string; className: string }>

const CARD_NOTICE_KEYS = {
  modelUnavailable: 'settings.dependencies.localModels.notice.modelUnavailable',
  downloadFailed: 'settings.dependencies.localModels.notice.downloadFailed',
  insufficientDisk: 'backup.error.disk_full',
  incompleteCache: 'settings.dependencies.localModels.notice.incompleteCache',
  missingRuntime: 'settings.dependencies.localModels.notice.missingRuntime',
  removeFailed: 'settings.dependencies.localModels.notice.removeFailed',
  inUse: 'settings.dependencies.localModels.notice.inUse'
} as const

type CardNotice = keyof typeof CARD_NOTICE_KEYS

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
    summaryKey: 'settings.dependencies.localModels.summary.lfm2.5-1.2b-q4_k_m',
    sources: ['LiquidAI/LFM2.5-1.2B-Instruct-GGUF']
  },
  'gemma-4-e4b-it-q4_0': {
    icon: <MessageSquareText className="size-5" />,
    name: 'Gemma 4 E4B IT',
    summaryKey: 'settings.dependencies.localModels.summary.gemma-4-e4b-it-q4_0',
    sources: ['ggml-org/gemma-4-E4B-it-GGUF']
  },
  'gpt-oss-20b-mxfp4': {
    icon: <MessageSquareText className="size-5" />,
    name: 'gpt-oss-20b',
    summaryKey: 'settings.dependencies.localModels.summary.gpt-oss-20b-mxfp4',
    sources: ['ggml-org/gpt-oss-20b-GGUF']
  },
  'qwen3.8-flash-next-iq4_nl': {
    icon: <MessageSquareText className="size-5" />,
    name: 'Qwen3.8-Flash-Next',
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
    nameKey: 'settings.dependencies.localModels.chat.qwen3_5_4b',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.5-4b-q4_k_m',
    sources: ['unsloth/Qwen3.5-4B-GGUF']
  },
  'qwen3.5-9b-q4_k_m': {
    icon: <MessageSquareText className="size-5" />,
    nameKey: 'settings.dependencies.localModels.chat.qwen3_5_9b',
    summaryKey: 'settings.dependencies.localModels.summary.qwen3.5-9b-q4_k_m',
    sources: ['unsloth/Qwen3.5-9B-GGUF']
  }
} as const satisfies Record<
  LocalModelBundleId,
  { icon: ReactNode; nameKey?: string; name?: string; summaryKey?: string; sources: readonly string[] }
>

/**
 * Settings-specific notice state layered over the shared local-model lifecycle.
 */
function useLocalModelCard(id: LocalModelBundleId, onCreateAgent?: (modelId: UniqueModelId) => void) {
  const localModel = useLocalModel(id)
  const [notice, setNotice] = useState<CardNotice | null>(null)
  const mountedRef = useRef(true)
  const deploying = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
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

  const remove = async () => {
    setNotice(null)
    try {
      const { removed } = await localModel.remove()
      if (!mountedRef.current) return
      if (!removed) setNotice('inUse')
    } catch {
      if (mountedRef.current) setNotice('removeFailed')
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
    download,
    remove
  }
}

type ListedModel = OutputFor<'local_model.list'>['models'][number]

interface ModelCardProps extends ListedModel {
  onCreateAgent: (modelId: UniqueModelId) => void
  /** Lifted so the section can hide every card at once when the platform is unsupported. */
  onStatusChange: (id: LocalModelBundleId, status: LocalModelStatus) => void
}

const ModelCard: FC<ModelCardProps> = ({
  id,
  capability,
  memory,
  chatValidationPending,
  onStatusChange,
  onCreateAgent
}) => {
  const { t } = useTranslation()
  const { status, percent, remainingDownloadBytes, notice, download, cancel, remove } = useLocalModelCard(
    id,
    capability === 'llm' ? onCreateAgent : undefined
  )
  const card = MODEL_CARDS[id]
  const { icon, sources } = card
  useEffect(() => {
    onStatusChange(id, status)
  }, [id, status, onStatusChange])
  if (status === 'unsupported' && capability !== 'llm') return null
  const ready = status === 'ready'
  const downloading = status === 'downloading'
  const retrying = status === 'error'
  const rating =
    capability === 'llm'
      ? FIT_BADGES[
          status === 'unsupported' && !chatValidationPending ? 'not_recommended' : (memory?.fit ?? 'unverified')
        ]
      : null
  const description = 'summaryKey' in card ? card.summaryKey : null

  return (
    <div
      id={id === 'funasr-nano-int8' ? 'voice-resources' : id}
      role="listitem"
      className="flex flex-col rounded-xl border border-border p-4 transition-colors duration-200 ease-in-out hover:border-border-strong"
      style={{ backgroundColor: 'var(--settings-group-background, var(--card))' }}>
      <div className="flex items-start gap-3">
        <div
          className={cn(
            'flex size-10 shrink-0 items-center justify-center rounded-xl',
            ready ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'
          )}>
          {icon}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-foreground text-sm font-medium">
              {'name' in card ? card.name : t(card.nameKey)}
            </span>
            {ready && (
              <Badge variant="secondary" className="px-1.5 py-0 text-[11px] leading-4">
                {t('settings.dependencies.localModels.status.ready')}
              </Badge>
            )}
          </div>
          {description && <p className="mt-1 text-xs text-muted-foreground">{t(description)}</p>}
          {rating && (
            <Badge variant="outline" className={cn('mt-1 gap-1', rating.className)}>
              <rating.Icon className="size-3" aria-hidden="true" />
              {t(rating.labelKey)}
            </Badge>
          )}
          {!ready && remainingDownloadBytes !== undefined && remainingDownloadBytes > 0 && (
            <p className="mt-1 text-xs text-muted-foreground">
              {t('settings.dependencies.localModels.remainingDownload', {
                size: formatFileSize(remainingDownloadBytes)
              })}
            </p>
          )}
          <div className="mt-1 flex flex-col text-[11px] leading-4">
            {sources.map((source) => (
              <a
                key={source}
                href={`https://huggingface.co/${source}`}
                target="_blank"
                rel="noreferrer"
                className="truncate text-muted-foreground hover:text-link hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
                title={source}>
                {source}
              </a>
            ))}
          </div>
        </div>
        {ready && (
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={async () => {
              if (
                capability === 'asr' &&
                !(await popup.confirm({
                  title: t('settings.voice.resources.remove_title'),
                  content: t('settings.voice.resources.remove_description'),
                  okText: t('settings.dependencies.localModels.remove'),
                  cancelText: t('common.cancel')
                }))
              )
                return
              await remove()
            }}
            aria-label={t('settings.dependencies.localModels.remove')}
            className="text-muted-foreground">
            <Trash2 className="size-3.5" />
          </Button>
        )}
      </div>
      {notice && (
        <p className={cn('mt-2 text-xs leading-4', notice === 'inUse' ? 'text-muted-foreground' : 'text-destructive')}>
          {t(CARD_NOTICE_KEYS[notice])}
        </p>
      )}

      {downloading && (
        <div className="mt-3 space-y-1.5">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${percent}%` }} />
          </div>
          <div className="flex items-center justify-between text-muted-foreground text-xs">
            <span>{t('settings.dependencies.localModels.status.downloading')}</span>
            <span>{percent}%</span>
          </div>
        </div>
      )}

      {(!ready || capability === 'llm') && (
        <div className="mt-auto pt-3">
          <div className="pt-3">
            {downloading ? (
              <Button variant="outline" size="sm" className="h-7 w-full gap-1 text-xs" onClick={() => void cancel()}>
                <X className="size-3.5" />
                {t('settings.dependencies.localModels.cancel')}
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                className="h-7 w-full gap-1 text-xs"
                disabled={
                  chatValidationPending || status === 'unsupported' || (!ready && memory?.fit === 'not_recommended')
                }
                onClick={() => void download()}>
                {ready ? (
                  <MessageSquareText className="size-3.5" />
                ) : retrying ? (
                  <RefreshCw className="size-3.5" />
                ) : (
                  <Download className="size-3.5" />
                )}
                {t(
                  capability === 'llm'
                    ? ready
                      ? 'settings.dependencies.localModels.use'
                      : 'settings.dependencies.localModels.deployAgent'
                    : retrying
                      ? 'common.retry'
                      : 'settings.dependencies.localModels.download'
                )}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Local model download cards, one per installable bundle as reported by the registry and
 * grouped by what the model is for. Each is wired to its own download backend over IpcApi.
 */
const LocalModelsSection: FC = () => {
  const accelerationId = useId()
  const { t } = useTranslation()
  const accelerationId = useId()
  const navigate = useNavigate()
  const [agentModel, setAgentModel] = useState<UniqueModelId | null>(null)
  const [hardwareAccelerationEnabled, setHardwareAccelerationEnabled] = usePreference(
    'feature.local_model.hardware_acceleration.enabled'
  )
  const [accelerationSupported, setAccelerationSupported] = useState(false)
  const [models, setModels] = useState<ListedModel[]>([])
  const [statuses, setStatuses] = useState<Partial<Record<LocalModelBundleId, LocalModelStatus>>>({})

  const handleStatusChange = useCallback((id: LocalModelBundleId, status: LocalModelStatus) => {
    setStatuses((previous) => (previous[id] === status ? previous : { ...previous, [id]: status }))
  }, [])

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
        if (mounted) setModels(result.models)
      })
      .catch((error) => logger.warn('Failed to list local models', error as Error))
    return () => {
      mounted = false
    }
  }, [])

  const unsupported =
    models.length > 0 && models.every((model) => model.capability !== 'llm' && statuses[model.id] === 'unsupported')
  const groups = LOCAL_MODEL_CAPABILITIES.map((capability) => ({
    capability,
    models: models.filter((model) => model.capability === capability)
  })).filter(
    (group) => group.capability === 'llm' || group.models.some((model) => statuses[model.id] !== 'unsupported')
  )

  return (
    <div className="min-w-0">
      <SettingsPageHeader
        title={t('settings.dependencies.localModels.title')}
        help={t('settings.dependencies.localModels.description')}
        action={
          accelerationSupported && !unsupported ? (
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1.5">
                <Label htmlFor={accelerationId} className="text-xs font-normal text-muted-foreground">
                  {t('settings.dependencies.localModels.acceleration.label')}
                </Label>
                <HelpTooltip content={t('settings.dependencies.localModels.acceleration.description')} />
              </div>
              <Switch
                id={accelerationId}
                size="sm"
                checked={hardwareAccelerationEnabled}
                onCheckedChange={(enabled) => void setHardwareAccelerationEnabled(enabled)}
              />
            </div>
          ) : null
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
        <div className="grid grid-cols-1 gap-x-3 gap-y-4 sm:grid-cols-2">
          {groups.map(({ capability, models: groupModels }) => (
            <section key={capability} className={cn('flex min-w-0 flex-col', capability === 'llm' && 'col-span-full')}>
              <h3 className="mb-2 font-medium text-muted-foreground text-xs leading-5">
                {t(GROUP_TITLE_KEYS[capability])}
              </h3>
              <div
                role="list"
                className={cn('grid flex-1 grid-cols-1 gap-3', capability === 'llm' && 'sm:grid-cols-2')}>
                {groupModels.map((model) => (
                  <ModelCard
                    key={model.id}
                    {...model}
                    onStatusChange={handleStatusChange}
                    onCreateAgent={setAgentModel}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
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
