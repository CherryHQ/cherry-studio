import {
  Boxes,
  Download,
  type LucideIcon,
  MessageSquareText,
  Mic,
  RefreshCw,
  ScanText,
  Trash2,
  Volume2,
  X
} from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, HelpTooltip, Label, Switch, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { LocalModelDownloadProgress } from '@renderer/components/LocalModelDownloadProgress'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader,
  SettingTitle,
  SettingTitleExternalLink
} from '@renderer/components/SettingsPrimitives'
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { ipcApi } from '@renderer/ipc'
import {
  settingsFlatDividerClassName,
  settingsFlatFieldClassName,
  settingsFlatGroupClassName
} from '@renderer/pages/settings/settingsStyles'
import { popup } from '@renderer/services/popup'
import { cn } from '@renderer/utils/style'
import {
  LOCAL_MODEL_CAPABILITIES,
  type LocalChatModelFit,
  type LocalModelBundleId,
  type LocalModelCapability,
  type LocalModelStatus
} from '@shared/data/presets/localModel'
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
    labelKey: 'settings.dependencies.localModels.fit.recommended',
    className: 'border-success-border bg-success-subtle text-success-subtle-foreground'
  },
  runnable: {
    labelKey: 'settings.dependencies.localModels.fit.runnable',
    className: 'border-warning-border bg-warning-subtle text-warning-subtle-foreground'
  },
  not_recommended: {
    labelKey: 'settings.dependencies.localModels.fit.not_recommended',
    className: 'border-error-border bg-error-subtle text-error-subtle-foreground'
  }
} as const satisfies Record<LocalChatModelFit, { labelKey: string; className: string }>

const MODEL_NOTICE_KEYS = {
  downloadFailed: 'settings.dependencies.localModels.notice.downloadFailed',
  incompleteCache: 'settings.dependencies.localModels.notice.incompleteCache',
  missingRuntime: 'settings.dependencies.localModels.notice.missingRuntime',
  removeFailed: 'settings.dependencies.localModels.notice.removeFailed',
  inUse: 'settings.dependencies.localModels.notice.inUse'
} as const

type ModelNotice = keyof typeof MODEL_NOTICE_KEYS

const modelDividerClassName = cn(settingsFlatDividerClassName, 'my-0')

const MODEL_CAPABILITY_ICONS = {
  asr: Mic,
  tts: Volume2,
  embedding: Boxes,
  ocr: ScanText,
  llm: MessageSquareText
} satisfies Record<LocalModelCapability, LucideIcon>

/** Display metadata belongs to the installed model, not its capability. */
const MODEL_METADATA = {
  'qwen3-asr-1.7b-8bit': {
    nameKey: 'settings.voice.model.qwen3_asr',
    sources: ['Qwen/Qwen3-ASR-1.7B-hf']
  },
  'kokoro-multi-lang-v1.1': {
    nameKey: 'settings.voice.model.kokoro_tts',
    sources: ['csukuangfj/kokoro-multi-lang-v1_1']
  },
  'qwen3-tts-0.6b-customvoice-8bit': {
    nameKey: 'settings.voice.model.qwen3_tts',
    sources: ['Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice']
  },
  'funasr-nano-int8': {
    nameKey: 'settings.voice.model.funasr',
    sources: ['csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30']
  },
  'qwen3-embedding-0.6b': {
    nameKey: 'settings.dependencies.localModels.embedding.name',
    sources: ['onnx-community/Qwen3-Embedding-0.6B-ONNX']
  },
  'pp-ocrv6-medium': {
    nameKey: 'settings.dependencies.localModels.ocr.name',
    sources: ['PaddlePaddle/PP-OCRv6_medium_det_onnx', 'PaddlePaddle/PP-OCRv6_medium_rec_onnx']
  },
  'qwen3.5-4b-q4_k_m': {
    nameKey: 'settings.dependencies.localModels.chat.qwen3_5_4b',
    sources: ['unsloth/Qwen3.5-4B-GGUF']
  },
  'qwen3.5-9b-q4_k_m': {
    nameKey: 'settings.dependencies.localModels.chat.qwen3_5_9b',
    sources: ['unsloth/Qwen3.5-9B-GGUF']
  }
} as const satisfies Record<LocalModelBundleId, { nameKey: string; sources: readonly string[] }>

/**
 * Settings-specific notice state layered over the shared local-model lifecycle.
 */
function useLocalModelRow(id: LocalModelBundleId) {
  const localModel = useLocalModel(id)
  const [notice, setNotice] = useState<ModelNotice | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const download = async () => {
    setNotice(null)
    try {
      await localModel.download()
    } catch {
      if (mountedRef.current) setNotice('downloadFailed')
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
    notice:
      notice ??
      (localModel.status === 'error'
        ? localModel.errorCode === 'incomplete_cache'
          ? 'incompleteCache'
          : 'downloadFailed'
        : localModel.hintCode === 'missing_shared_runtime'
          ? 'missingRuntime'
          : null),
    download,
    remove
  }
}

type ListedModel = OutputFor<'local_model.list'>['models'][number]

interface ModelRowProps extends ListedModel {
  /** Report platform support to the containing list. */
  onStatusChange: (id: LocalModelBundleId, status: LocalModelStatus) => void
}

const ModelRow: FC<ModelRowProps> = ({ id, capability, memory, onStatusChange }) => {
  const { t } = useTranslation()
  const { status, percent, notice, download, cancel, remove } = useLocalModelRow(id)
  const { nameKey, sources } = MODEL_METADATA[id]
  const CapabilityIcon = MODEL_CAPABILITY_ICONS[capability]

  useEffect(() => {
    onStatusChange(id, status)
  }, [id, status, onStatusChange])
  if (status === 'unsupported') return null
  const ready = status === 'ready'
  const downloading = status === 'downloading'
  const retrying = status === 'error'
  const memoryText =
    memory &&
    t('settings.dependencies.localModels.memory', {
      size: (memory.bytes / 1024 ** 3).toFixed(1),
      context: memory.contextSize / 1024
    })
  const removeLabel = t('settings.dependencies.localModels.remove')
  const ActionIcon = downloading ? X : retrying ? RefreshCw : Download

  return (
    <>
      <SettingRow
        id={id === 'funasr-nano-int8' ? 'voice-resources' : id}
        role="listitem"
        className="scroll-mt-6 flex-nowrap gap-x-3 py-3">
        <CapabilityIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" />
        <div className="min-w-0 flex-1 space-y-1">
          <SettingRowTitle className="gap-x-2 font-medium">
            <span className="min-w-0 break-words">{t(nameKey)}</span>
            {ready && (
              <Badge variant="secondary" className="px-1.5 py-0">
                {t('settings.dependencies.localModels.status.ready')}
              </Badge>
            )}
          </SettingRowTitle>
          {memory && (
            <div className="flex items-center gap-1.5 text-xs leading-5 text-muted-foreground">
              <Badge
                variant="outline"
                className={cn('px-1.5 py-0 text-[11px] leading-4', FIT_BADGES[memory.fit].className)}>
                {t(FIT_BADGES[memory.fit].labelKey)}
              </Badge>
              <span className="truncate" title={memoryText}>
                {memoryText}
              </span>
            </div>
          )}
          <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-0.5 text-xs leading-4">
            {sources.map((source) => (
              <SettingTitleExternalLink
                key={source}
                href={`https://huggingface.co/${source}`}
                className="max-w-full truncate text-muted-foreground hover:text-link focus-visible:rounded-sm focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
                title={source}>
                {source}
              </SettingTitleExternalLink>
            ))}
          </div>
          {notice && (
            <p
              className={cn(
                'text-xs leading-5',
                notice === 'inUse' || notice === 'missingRuntime' ? 'text-muted-foreground' : 'text-destructive'
              )}>
              {t(MODEL_NOTICE_KEYS[notice])}
            </p>
          )}
          {downloading && (
            <LocalModelDownloadProgress percent={percent} className={cn('mt-2', settingsFlatFieldClassName)} />
          )}
        </div>
        {ready ? (
          <Tooltip title={removeLabel} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={async () => {
                if (
                  capability === 'asr' &&
                  !(await popup.confirm({
                    title: t('settings.voice.resources.remove_title'),
                    content: t('settings.voice.resources.remove_description'),
                    okText: removeLabel,
                    cancelText: t('common.cancel')
                  }))
                )
                  return
                await remove()
              }}
              aria-label={removeLabel}
              className="size-8 text-muted-foreground hover:text-destructive focus-visible:text-destructive">
              <Trash2 aria-hidden="true" />
            </Button>
          </Tooltip>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8"
            onClick={() => void (downloading ? cancel() : download())}>
            <ActionIcon aria-hidden="true" />
            {t(
              downloading
                ? 'settings.dependencies.localModels.cancel'
                : retrying
                  ? 'common.retry'
                  : 'settings.dependencies.localModels.download'
            )}
          </Button>
        )}
      </SettingRow>
      <SettingDivider aria-hidden="true" className={modelDividerClassName} />
    </>
  )
}

/**
 * Lists installable local model bundles reported by the registry, grouped by capability.
 * Each is wired to its own download backend over IpcApi.
 */
const LocalModelsSection: FC = () => {
  const accelerationId = useId()
  const { t } = useTranslation()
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

  const unsupported = models.length > 0 && models.every((model) => statuses[model.id] === 'unsupported')
  const showAcceleration = accelerationSupported && !unsupported
  const groups = LOCAL_MODEL_CAPABILITIES.map((capability) => ({
    capability,
    models: models.filter((model) => model.capability === capability)
  })).filter((group) => group.models.some((model) => statuses[model.id] !== 'unsupported'))

  return (
    <div className="min-w-0">
      <SettingsPageHeader
        title={t('settings.dependencies.localModels.title')}
        help={t('settings.dependencies.localModels.description')}
      />
      {showAcceleration && (
        <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow>
            <SettingRowTitle>
              <Label htmlFor={accelerationId} className="cursor-pointer font-normal text-foreground">
                {t('settings.dependencies.localModels.acceleration.label')}
              </Label>
              <HelpTooltip content={t('settings.dependencies.localModels.acceleration.description')} />
            </SettingRowTitle>
            <Switch
              id={accelerationId}
              checked={hardwareAccelerationEnabled}
              onCheckedChange={(enabled) => void setHardwareAccelerationEnabled(enabled)}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </SettingGroup>
      )}
      {unsupported ? (
        <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, !showAcceleration && 'mt-0')}>
          {models.length > 0 && <SettingDivider aria-hidden="true" className={modelDividerClassName} />}
          <p role="status" className="py-6 text-center text-sm text-muted-foreground">
            {t('settings.dependencies.localModels.unsupported')}
          </p>
          <SettingDivider className={modelDividerClassName} />
        </SettingGroup>
      ) : (
        groups.map(({ capability, models: groupModels }, index) => (
          <SettingGroup
            key={capability}
            variant="plain"
            className={cn(settingsFlatGroupClassName, !showAcceleration && index === 0 && 'mt-0')}>
            <SettingTitle role="heading" aria-level={2}>
              {t(GROUP_TITLE_KEYS[capability])}
            </SettingTitle>
            <SettingDivider aria-hidden="true" className={cn(settingsFlatDividerClassName, 'mb-0')} />
            <div role="list">
              {groupModels.map((model) => (
                <ModelRow key={model.id} {...model} onStatusChange={handleStatusChange} />
              ))}
            </div>
          </SettingGroup>
        ))
      )}
    </div>
  )
}

export default LocalModelsSection
