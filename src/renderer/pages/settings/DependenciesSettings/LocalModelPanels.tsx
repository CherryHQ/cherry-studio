import {
  CircleAlert,
  Cpu,
  Box,
  FolderOpen,
  Gauge,
  Globe,
  HardDrive,
  Layers,
  MemoryStick,
  RefreshCw,
  SlidersHorizontal,
  Thermometer,
  Timer,
  Trash2,
  Zap,
  CircuitBoard,
  type LucideIcon
} from 'lucide-react'
import { useId, useState, useEffect, useRef, useCallback, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  Badge,
  Button,
  HelpTooltip,
  Input,
  Label,
  PageSidePanel,
  Progress,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { providerIconRef, useIcon } from '@cherrystudio/ui/icons'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import amd from '@renderer/assets/images/dependencies/amd.svg'
import apple from '@renderer/assets/images/dependencies/apple.svg'
import intel from '@renderer/assets/images/dependencies/intel.svg'
import nvidia from '@renderer/assets/images/dependencies/nvidia.svg'
import snapdragon from '@renderer/assets/images/dependencies/snapdragon.svg'
import {
  MetricSparkline,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useLocalRuntimeInfo } from '@renderer/hooks/useLocalModelCatalog'
import { ipcApi } from '@renderer/ipc'
import {
  settingsFlatDividerClassName,
  settingsFlatGroupClassName,
  settingsSelectContentClassName
} from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { formatFileSize } from '@renderer/utils/file'
import { getGenerationTokensPerSecond } from '@renderer/utils/generationSpeed'
import { cn } from '@renderer/utils/style'
import type { LocalModelDownloadSource } from '@shared/data/preference/preferenceTypes'
import { DEFAULT_IDLE_UNLOAD_MINUTES } from '@shared/data/presets/localLlm'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { localModelErrorCodes } from '@shared/ipc/errors/localModel'
import type { OutputFor } from '@shared/ipc/types'

type Host = OutputFor<'local_model.list'>['host']
type RuntimeInfo = OutputFor<'local_model.get_runtime_info'>
const logger = loggerService.withContext('LocalModelPanels')
const platforms: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }
const backends = { metal: 'Metal', cuda: 'CUDA', vulkan: 'Vulkan', cpu: 'CPU', coreml: 'Core ML', directml: 'DirectML' }
const runtimeNames = {
  'llama-server': 'llama-server',
  'onnxruntime-node': 'ONNX Runtime',
  'mlx-node': 'MLX',
  'sherpa-onnx': 'Sherpa-ONNX'
} satisfies Record<RuntimeInfo['runtimes'][number]['id'], string>

const runtimeRoleTags = {
  'llama-server': ['settings.dependencies.localModels.category.llm'],
  'onnxruntime-node': [
    'settings.dependencies.localModels.category.embedding',
    'settings.dependencies.localModels.category.ocr'
  ],
  'mlx-node': ['settings.dependencies.localModels.category.llm', 'settings.dependencies.localModels.category.audio'],
  'sherpa-onnx': ['settings.dependencies.localModels.category.audio']
} as const satisfies Record<RuntimeInfo['runtimes'][number]['id'], readonly string[]>

const MAX_IDLE_UNLOAD_MINUTES = Math.floor((2 ** 31 - 1) / 60_000)

const badges = {
  apple: [apple, 'bg-[#22262c]', 'size-3.5'],
  nvidia: [nvidia, 'bg-[#19251b]', 'size-10'],
  amd: [amd, 'bg-[#351e22]', 'size-7'],
  intel: [intel, 'bg-[#102e4e]', 'size-10'],
  snapdragon: [snapdragon, 'bg-[#451a24]', 'size-6']
} as const

function cpuBrand(name: string) {
  if (/\bApple\b/i.test(name)) return 'apple'
  if (/\bIntel\b/i.test(name)) return 'intel'
  if (/\b(AMD|Ryzen)\b/i.test(name)) return 'amd'
  if (/\b(Qualcomm|Snapdragon)\b/i.test(name)) return 'snapdragon'
  return undefined
}

function Chip({ brand, name }: { brand?: keyof typeof badges; name: string }) {
  const badge = brand && badges[brand]
  const series = brand === 'apple' && name.match(/\bM\d+\b/i)?.[0]
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex size-11 shrink-0 items-center justify-center gap-px rounded-xl border border-border-subtle text-xs font-semibold',
        badge ? 'text-white outline-1 -outline-offset-4 outline-white/25' : 'bg-muted text-muted-foreground',
        badge?.[1]
      )}>
      {badge ? <img src={badge[0]} alt="" className={badge[2]} /> : <Cpu className="size-5" />}
      {series}
    </span>
  )
}

const SAMPLE_INTERVAL_MS = 2000
const HISTORY_SIZE = 30

function Memory({ label, free, total, tokens }: { tokens?: boolean; label: string; free?: number; total: number }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3">
        <span>{label}</span>
        <span className="shrink-0 font-medium tabular-nums">
          {free !== undefined && <>{tokens ? free.toLocaleString() : formatFileSize(free)} / </>}
          {tokens ? total.toLocaleString() : formatFileSize(total)}
        </span>
      </div>
      {free !== undefined && total > 0 && (
        <Progress
          aria-label={label}
          value={Math.min(free, total)}
          max={total}
          className="h-1.5 bg-muted [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-success"
        />
      )}
    </div>
  )
}

type MachineProps = { host: Host; session?: NonNullable<OutputFor<'local_model.get_loaded_models'>>['session'] }

export function RuntimeList({ session, onUpdated }: Pick<MachineProps, 'session'> & { onUpdated?: () => void }) {
  const { t } = useTranslation()
  const accelId = useId()
  const [enabled, setEnabled] = usePreference('feature.local_model.hardware_acceleration.enabled')
  const { data: info, error, mutate } = useLocalRuntimeInfo()
  const [updatingId, setUpdatingId] = useState<string | null>(null)
  const [configuringId, setConfiguringId] = useState<RuntimeInfo['runtimes'][number]['id'] | null>(null)
  const updateRuntime = async (runtimeId: RuntimeInfo['runtimes'][number]['id']) => {
    setUpdatingId(runtimeId)
    try {
      await ipcApi.request('local_model.update_shared_runtime', { id: runtimeId })
      await mutate()
      onUpdated?.()
    } catch (err) {
      logger.warn('Failed to update shared runtime', err as Error)
      const inUse = err instanceof IpcError && err.code === localModelErrorCodes.RUNTIME_IN_USE
      toast.error(t(inUse ? 'settings.dependencies.localModels.notice.runtimeInUse' : 'common.error'))
    } finally {
      setUpdatingId(null)
    }
  }
  const openFolder = async (runtimeId: RuntimeInfo['runtimes'][number]['id']) => {
    try {
      await ipcApi.request('local_model.open_runtime_folder', { id: runtimeId })
    } catch (err) {
      logger.warn('Failed to open runtime folder', err as Error)
      toast.error(t('library.skill_detail.open_folder_failed'))
    }
  }
  const hasSettings = (runtimeId: RuntimeInfo['runtimes'][number]['id']) =>
    runtimeId === 'onnxruntime-node' && info?.onnxProvider !== 'cpu'
  const activeRuntime = configuringId ? info?.runtimes.find((r) => r.id === configuringId) : undefined

  return (
    <div className="text-sm">
      {!info && !error && <Skeleton className="h-24" />}
      {error && (
        <Button variant="outline" size="sm" onClick={() => void mutate()}>
          {t('common.retry')}
        </Button>
      )}
      {info && info.runtimes.length > 0 && (
        <div>
          {info.runtimes.map(({ id: runtimeId, installed, version, availableVersion }, index) => (
            <div key={runtimeId}>
              {index > 0 && <SettingDivider className={settingsFlatDividerClassName} />}
              <SettingRow className="min-h-11 py-2.5">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="font-medium">{runtimeNames[runtimeId]}</span>
                  <div className="flex items-center gap-1">
                    {runtimeRoleTags[runtimeId].map((tagKey) => (
                      <Badge
                        key={tagKey}
                        variant="secondary"
                        className="h-5 px-1.5 text-[11px] font-normal text-muted-foreground">
                        {t(tagKey)}
                      </Badge>
                    ))}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {installed && version && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      v{version}
                      {availableVersion && availableVersion !== version && ` → v${availableVersion}`}
                    </span>
                  )}
                  {installed && runtimeId === 'onnxruntime-node' && (
                    <span className="text-xs text-muted-foreground">
                      {backends[enabled ? info.onnxProvider : 'cpu']}
                    </span>
                  )}
                  {installed && session?.backend && runtimeId === session.engine && (
                    <span className="text-xs text-muted-foreground">{backends[session.backend]}</span>
                  )}
                  {installed && availableVersion && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7"
                      disabled={updatingId !== null}
                      onClick={() => void updateRuntime(runtimeId)}>
                      <RefreshCw
                        className={cn('size-3.5', updatingId === runtimeId && 'animate-spin')}
                        aria-hidden="true"
                      />
                      {t('settings.dependencies.localModels.updateRuntime')}
                    </Button>
                  )}
                  {(!installed || !availableVersion) && (
                    <span className={cn('text-xs', !installed && 'text-muted-foreground')}>
                      {installed
                        ? t('settings.dependencies.localModels.machine.installed')
                        : t('settings.dependencies.localModels.machine.notInstalled')}
                    </span>
                  )}
                  {installed && (
                    <Tooltip title={t('library.skill_detail.open_folder')} asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="size-7 text-muted-foreground"
                        aria-label={`${runtimeNames[runtimeId]} · ${t('library.skill_detail.open_folder')}`}
                        onClick={() => void openFolder(runtimeId)}>
                        <FolderOpen className="size-3.5" aria-hidden="true" />
                      </Button>
                    </Tooltip>
                  )}
                  {hasSettings(runtimeId) && (
                    <Tooltip title={t('common.settings')} asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="size-7 text-muted-foreground"
                        aria-label={`${runtimeNames[runtimeId]} · ${t('common.settings')}`}
                        onClick={() => setConfiguringId(runtimeId)}>
                        <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                      </Button>
                    </Tooltip>
                  )}
                </div>
              </SettingRow>
            </div>
          ))}
        </div>
      )}
      {activeRuntime && info && (
        <PageSidePanel
          open
          onClose={() => setConfiguringId(null)}
          title={runtimeNames[activeRuntime.id]}
          closeLabel={t('common.close')}>
          <div className="space-y-4 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              {runtimeRoleTags[activeRuntime.id].map((tagKey) => (
                <Badge
                  key={tagKey}
                  variant="secondary"
                  className="h-5 px-1.5 text-[11px] font-normal text-muted-foreground">
                  {t(tagKey)}
                </Badge>
              ))}
              {activeRuntime.installed && activeRuntime.version && (
                <span className="text-xs text-muted-foreground tabular-nums">v{activeRuntime.version}</span>
              )}
              <span className={cn('ms-auto text-xs', !activeRuntime.installed && 'text-muted-foreground')}>
                {activeRuntime.installed
                  ? t('settings.dependencies.localModels.machine.installed')
                  : t('settings.dependencies.localModels.machine.notInstalled')}
              </span>
            </div>
            <SettingDivider className={settingsFlatDividerClassName} />
            {activeRuntime.id === 'onnxruntime-node' && info.onnxProvider !== 'cpu' && (
              <SettingRow className="min-h-11 py-2">
                <Label htmlFor={accelId} className="font-normal">
                  {info.onnxProvider === 'coreml'
                    ? t('settings.dependencies.localModels.acceleration.appleSilicon')
                    : `${t('settings.dependencies.localModels.acceleration.label')} (${backends[info.onnxProvider]})`}
                </Label>
                <Switch id={accelId} checked={enabled} onCheckedChange={(value) => void setEnabled(value)} />
              </SettingRow>
            )}
            {activeRuntime.installed && (
              <>
                <SettingDivider className={settingsFlatDividerClassName} />
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {activeRuntime.availableVersion && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={updatingId !== null}
                      onClick={() => void updateRuntime(activeRuntime.id)}>
                      <RefreshCw
                        className={cn('size-3.5', updatingId === activeRuntime.id && 'animate-spin')}
                        aria-hidden="true"
                      />
                      {t('settings.dependencies.localModels.updateRuntime')}
                    </Button>
                  )}
                  <Button type="button" variant="outline" size="sm" onClick={() => void openFolder(activeRuntime.id)}>
                    <FolderOpen className="size-3.5" aria-hidden="true" />
                    {t('library.skill_detail.open_folder')}
                  </Button>
                </div>
              </>
            )}
          </div>
        </PageSidePanel>
      )}
    </div>
  )
}

const HUGGINGFACE_ICON_REF = providerIconRef('huggingface')
const MODELSCOPE_ICON_REF = providerIconRef('modelscope')

export function DownloadSourceAvatar({ source, size = 18 }: { source: LocalModelDownloadSource; size?: number }) {
  const HfIcon = useIcon(source === 'huggingface' || source === 'hf-mirror' ? HUGGINGFACE_ICON_REF : undefined)
  const MsIcon = useIcon(source === 'modelscope' ? MODELSCOPE_ICON_REF : undefined)
  if (source === 'auto') {
    return (
      <span
        aria-hidden="true"
        style={{ width: size, height: size }}
        className="inline-flex shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Globe className="size-3" />
      </span>
    )
  }
  if (source === 'modelscope') {
    return MsIcon ? (
      <MsIcon.Avatar size={size} shape="circle" className="shrink-0" />
    ) : (
      <span
        aria-hidden="true"
        style={{ width: size, height: size }}
        className="inline-flex shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Globe className="size-3" />
      </span>
    )
  }
  const avatar = HfIcon ? (
    <HfIcon.Avatar size={size} shape="circle" className="shrink-0" />
  ) : (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className="inline-flex shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
      <Globe className="size-3" />
    </span>
  )
  if (source === 'hf-mirror') {
    return (
      <span className="relative inline-flex shrink-0 items-center justify-center" aria-hidden="true">
        {avatar}
        <span className="text-warning-foreground absolute -right-0.5 -bottom-0.5 flex size-2.5 items-center justify-center rounded-full bg-warning ring-1 ring-background">
          <Zap className="size-1.5 fill-current" />
        </span>
      </span>
    )
  }
  return avatar
}

export function DownloadHostAvatar({ host, size = 14 }: { host: string; size?: number }) {
  const lower = host.toLowerCase()
  if (lower.includes('hf-mirror.com')) return <DownloadSourceAvatar source="hf-mirror" size={size} />
  if (lower.includes('huggingface.co') || lower.includes('hf.co')) {
    return <DownloadSourceAvatar source="huggingface" size={size} />
  }
  if (lower.includes('modelscope.cn')) return <DownloadSourceAvatar source="modelscope" size={size} />
  return null
}

export function AdvancedPanel({ session, onUpdated }: Pick<MachineProps, 'session'> & { onUpdated?: () => void }) {
  const { t } = useTranslation()
  const sourceLabelId = useId()
  const idleInputId = useId()
  const [downloadSource, setDownloadSource] = usePreference('feature.local_model.download_source')
  const [idleUnloadMinutes, setIdleUnloadMinutes] = usePreference('feature.local_model.idle_unload_minutes')
  const [idleDraft, setIdleDraft] = useState(String(idleUnloadMinutes ?? DEFAULT_IDLE_UNLOAD_MINUTES))
  const [cleaning, setCleaning] = useState(false)
  const {
    data: storage,
    error: storageError,
    mutate: refreshStorage
  } = useSWR('local_model.get_storage_info', () => ipcApi.request('local_model.get_storage_info'), {
    revalidateOnFocus: false
  })

  useEffect(() => {
    setIdleDraft(String(idleUnloadMinutes ?? DEFAULT_IDLE_UNLOAD_MINUTES))
  }, [idleUnloadMinutes])

  const commitIdleMinutes = (input?: HTMLInputElement) => {
    const fallback = idleUnloadMinutes ?? DEFAULT_IDLE_UNLOAD_MINUTES
    const trimmed = idleDraft.trim()
    if ((input && !input.validity.valid) || !/^\d+$/.test(trimmed)) {
      setIdleDraft(String(fallback))
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_IDLE_UNLOAD_MINUTES) {
      setIdleDraft(String(fallback))
      return
    }
    setIdleDraft(String(parsed))
    if (parsed !== idleUnloadMinutes) void setIdleUnloadMinutes(parsed)
  }

  const openModelsDir = async () => {
    try {
      await ipcApi.request('local_model.open_models_dir')
    } catch (err) {
      logger.warn('Failed to open local models directory', err as Error)
      toast.error(t('library.skill_detail.open_folder_failed'))
    }
  }

  const cleanCache = async () => {
    setCleaning(true)
    try {
      const result = await ipcApi.request('local_model.clean_cache')
      await refreshStorage()
      onUpdated?.()
      toast.success(
        result.freedBytes > 0
          ? t('settings.dependencies.localModels.advanced.storage.cleaned', {
              size: formatFileSize(result.freedBytes)
            })
          : t('settings.dependencies.localModels.advanced.storage.nothingToClean')
      )
    } catch (err) {
      logger.warn('Failed to clean local model cache', err as Error)
      toast.error(t('common.error'))
    } finally {
      setCleaning(false)
    }
  }

  const handleRuntimeUpdated = () => {
    void refreshStorage()
    onUpdated?.()
  }

  return (
    <div className="space-y-6">
      <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={3}>
          {t('settings.dependencies.localModels.advanced.general')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow className="min-h-11 py-2">
          <SettingRowTitle id={sourceLabelId} className="flex items-center gap-1.5">
            {t('settings.dependencies.localModels.advanced.downloadSource.label')}
            <HelpTooltip content={t('settings.dependencies.localModels.advanced.downloadSource.help')} />
          </SettingRowTitle>
          <Select
            value={downloadSource ?? 'auto'}
            onValueChange={(value) => void setDownloadSource(value as LocalModelDownloadSource)}>
            <SelectTrigger size="sm" className="h-8 w-64" aria-labelledby={sourceLabelId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={settingsSelectContentClassName} align="end">
              <SelectItem value="auto">
                <span className="flex items-center gap-2">
                  <DownloadSourceAvatar source="auto" />
                  <span>{t('settings.dependencies.localModels.advanced.downloadSource.auto')}</span>
                </span>
              </SelectItem>
              <SelectItem value="hf-mirror">
                <span className="flex items-center gap-2">
                  <DownloadSourceAvatar source="hf-mirror" />
                  <span>{t('settings.dependencies.localModels.advanced.downloadSource.hfMirror')}</span>
                </span>
              </SelectItem>
              <SelectItem value="modelscope">
                <span className="flex items-center gap-2">
                  <DownloadSourceAvatar source="modelscope" />
                  <span>{t('settings.dependencies.localModels.advanced.downloadSource.modelscope')}</span>
                </span>
              </SelectItem>
              <SelectItem value="huggingface">
                <span className="flex items-center gap-2">
                  <DownloadSourceAvatar source="huggingface" />
                  <span>{t('settings.dependencies.localModels.advanced.downloadSource.huggingface')}</span>
                  <Badge variant="secondary" className="h-4 px-1 font-mono text-[10px] leading-none">
                    Xet
                  </Badge>
                </span>
              </SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow className="min-h-11 py-2">
          <SettingRowTitle className="flex items-center gap-1.5">
            <Label htmlFor={idleInputId} className="font-normal">
              {t('settings.dependencies.localModels.idleUnloadMinutes')}
            </Label>
            <HelpTooltip content={t('settings.dependencies.localModels.advanced.idleUnload.help')} />
          </SettingRowTitle>
          <div className="flex items-center gap-2">
            <Input
              id={idleInputId}
              type="number"
              required
              min={0}
              max={MAX_IDLE_UNLOAD_MINUTES}
              step={1}
              value={idleDraft}
              onChange={(event) => setIdleDraft(event.target.value)}
              onBlur={(event) => commitIdleMinutes(event.currentTarget)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) commitIdleMinutes(event.currentTarget)
              }}
              className="h-8 w-24 text-right tabular-nums"
            />
            {idleDraft === '0' && (
              <span className="text-xs text-muted-foreground">
                {t('settings.dependencies.localModels.advanced.idleUnload.never')}
              </span>
            )}
          </div>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={3}>
          {t('settings.dependencies.localModels.advanced.storage.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        {!storage && !storageError ? (
          <Skeleton className="my-3 h-16" />
        ) : storageError ? (
          <div className="py-2">
            <Button variant="outline" size="sm" onClick={() => void refreshStorage()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : storage ? (
          <>
            <SettingRow className="min-h-11 gap-4 py-2">
              <div className="flex min-w-0 flex-1 items-baseline gap-3">
                <SettingRowTitle className="shrink-0">
                  {t('settings.dependencies.localModels.advanced.storage.directory')}
                </SettingRowTitle>
                <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={storage.modelsDir}>
                  {storage.modelsDir}
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 shrink-0"
                onClick={() => void openModelsDir()}>
                <FolderOpen className="size-3.5" aria-hidden="true" />
                {t('library.skill_detail.open_folder')}
              </Button>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow className="min-h-11 gap-4 py-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-4 gap-y-1">
                <SettingRowTitle className="shrink-0">
                  {t('settings.dependencies.localModels.advanced.storage.usage')}
                </SettingRowTitle>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t('settings.dependencies.localModels.advanced.storage.models')} {formatFileSize(storage.modelsBytes)}{' '}
                  · {t('settings.dependencies.localModels.advanced.storage.runtimes')}{' '}
                  {formatFileSize(storage.runtimesBytes)} ·{' '}
                  {t('settings.dependencies.localModels.advanced.storage.cache')} {formatFileSize(storage.cacheBytes)}
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 shrink-0"
                disabled={cleaning}
                onClick={() => void cleanCache()}>
                <Trash2 className="size-3.5" aria-hidden="true" />
                {t('settings.dependencies.localModels.advanced.storage.cleanCache')}
              </Button>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
          </>
        ) : null}
      </SettingGroup>

      <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={3}>
          {t('settings.dependencies.localModels.machine.runtimes')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <RuntimeList session={session} onUpdated={handleRuntimeUpdated} />
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </div>
  )
}

type Sample = OutputFor<'local_model.get_monitor'>
type Reading = Pick<Sample, 'cpu' | 'gpu' | 'availableBytes' | 'npuPowerWatts'>
type Severity = 'normal' | 'warning' | 'critical'

const severityToneClass: Record<Severity, string | undefined> = {
  normal: undefined,
  warning: 'text-warning',
  critical: 'text-destructive'
}

function tempTone(temp?: number): string | undefined {
  if (temp === undefined) return undefined
  if (temp >= 90) return 'font-medium text-destructive'
  if (temp >= 75) return 'font-medium text-warning'
  return undefined
}

function MetricRow({
  title,
  icon: Icon,
  tone,
  severity = 'normal',
  value,
  inlineValue = false,
  hint,
  hintTone,
  children,
  plot
}: {
  title: string
  icon: LucideIcon
  tone: string
  severity?: Severity
  value: ReactNode
  inlineValue?: boolean
  hint?: string
  hintTone?: string
  children?: ReactNode
  plot?: ReactNode
}) {
  return (
    <section
      aria-label={title}
      data-severity={severity}
      className="grid min-w-0 grid-cols-2 items-center gap-x-4 gap-y-3 border-b border-border/70 py-4 tabular-nums @lg:grid-cols-[minmax(9.5rem,24%)_minmax(0,1fr)_30%] @2xl:gap-x-6">
      <div
        className={cn(
          'flex min-w-0 flex-col gap-1',
          !plot && '@lg:col-span-2',
          inlineValue && '@lg:flex-row @lg:items-center @lg:gap-5'
        )}>
        <div className="flex items-center gap-2">
          <Icon aria-hidden className={cn('size-4 shrink-0', severityToneClass[severity] ?? tone)} />
          <h4 className="font-semibold wrap-anywhere">{title}</h4>
          {hint && (
            <span className={cn('truncate text-xs text-muted-foreground', hintTone)} title={hint}>
              {hint}
            </span>
          )}
        </div>
        <div
          className={cn(
            'font-semibold wrap-anywhere',
            !inlineValue && 'text-xl tracking-tight',
            severityToneClass[severity]
          )}>
          {value}
        </div>
      </div>
      {plot && <div className="min-w-0 @max-lg:order-last @max-lg:col-span-full">{plot}</div>}
      <div className="min-w-0 space-y-1.5 text-xs wrap-anywhere">{children}</div>
    </section>
  )
}

function Facts({ items }: { items: [string, string][] }) {
  return (
    <dl className="space-y-0.5">
      {items.map(([key, value]) => (
        <div key={key} className="flex justify-between gap-2">
          <dt className="text-muted-foreground">{key}</dt>
          <dd className="text-end font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function UsageBar({ label, value, total, tone }: { label: string; value: number; total: number; tone: string }) {
  const { t } = useTranslation()
  const used = Math.min(value, total)
  return (
    <div className="space-y-1.5">
      <Progress
        aria-label={label}
        value={used}
        max={total}
        className={cn('bg-muted [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-current', tone)}
      />
      <div className="flex justify-between gap-2 text-xs text-muted-foreground">
        <span>{t('agent.right_pane.info.context_categories.used')}</span>
        <span>{Math.round((used / total) * 100)}%</span>
      </div>
    </div>
  )
}

function useTrends(history: Reading[], total: number) {
  const root = useRef<HTMLDivElement>(null)
  const worker = useRef<Worker | null>(null)
  const [fallback, setFallback] = useState(false)
  useEffect(() => {
    if (fallback) return
    if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
      setFallback(true)
      return
    }
    const painter = new Worker(new URL('./hardwareTrend.worker.ts', import.meta.url), { type: 'module' })
    worker.current = painter
    painter.onmessage = ({ data }: { data: { id: string; bitmap: ImageBitmap } | null }) => {
      if (!data) {
        setFallback(true)
        return
      }
      const canvas = root.current?.querySelector<HTMLCanvasElement>('canvas[data-trend="' + data.id + '"]')
      const target = canvas?.getContext('bitmaprenderer')
      if (target) target.transferFromImageBitmap(data.bitmap)
      else {
        data.bitmap.close()
        setFallback(true)
      }
    }
    painter.onerror = () => setFallback(true)
    return () => {
      painter.terminate()
      worker.current = null
    }
  }, [fallback])
  const values = useCallback(
    (key: keyof Reading) => {
      if (key === 'availableBytes') return history.map((row) => 1 - row.availableBytes / total)
      if (key === 'npuPowerWatts') {
        const scale = Math.max(8, ...history.map((row) => row.npuPowerWatts ?? 0))
        return history.map((row) => (row.npuPowerWatts ?? 0) / scale)
      }
      return history.map((row) => (row[key] ?? 0) / 100)
    },
    [history, total]
  )
  useEffect(() => {
    if (fallback || !worker.current) return
    for (const canvas of root.current?.querySelectorAll<HTMLCanvasElement>('canvas[data-trend]') ?? []) {
      const id = canvas.dataset.trend as keyof Reading
      worker.current.postMessage({ id, color: getComputedStyle(canvas).color, values: values(id) })
    }
  }, [values, fallback])
  const plot = (key: keyof Reading, tone: string) =>
    fallback ? (
      <MetricSparkline values={values(key)} minRange={1} className={cn('h-10 w-full', tone)} />
    ) : (
      <canvas
        width={600}
        height={100}
        aria-hidden
        data-trend={key}
        className={cn('mx-auto h-auto w-full max-w-[21rem]', tone)}
      />
    )
  return { root, plot }
}

export function Monitor({
  host,
  residency,
  models
}: {
  host: Host
  residency?: OutputFor<'local_model.get_loaded_models'>
  models: readonly { id: string; name: string }[]
}) {
  const { t } = useTranslation()
  const session = residency?.session
  const readings = useRef<Reading[]>([])
  const { data, error, mutate } = useSWR(
    'local_model.get_monitor',
    async () => {
      const sample = await ipcApi.request('local_model.get_monitor')
      if (!sample) return
      const { cpu, gpu, availableBytes, npuPowerWatts } = sample
      const history = [...readings.current.slice(1 - HISTORY_SIZE), { cpu, gpu, availableBytes, npuPowerWatts }]
      readings.current = history
      return { ...sample, history }
    },
    {
      refreshInterval: (snapshot) => (snapshot ? SAMPLE_INTERVAL_MS : 0),
      dedupingInterval: 0,
      refreshWhenOffline: true,
      revalidateOnReconnect: false,
      focusThrottleInterval: 0,
      isVisible: () => !document.hidden,
      onError: (err) => logger.warn('Failed to sample local hardware', err)
    }
  )
  const history = data?.history ?? []
  const latest = data?.recent?.at(-1)
  const id = residency?.id ?? latest?.id
  const recent = data?.recent?.filter((entry) => entry.id === id) ?? []
  const last = recent.at(-1)
  const tps = last && getGenerationTokensPerSecond(last)
  const nameFor = (key: string) => models.find((model) => model.id === key)?.name ?? key
  const vramFree = data?.vramFreeBytes ?? host.vram?.freeBytes
  const disk = data?.diskFreeBytes ?? host.diskFreeBytes
  const brand = host.cpu ? cpuBrand(host.cpu) : host.gpuVendor
  const unified = host.platform === 'darwin' && host.arch === 'arm64'
  const { root, plot } = useTrends(history, host.totalBytes)
  const free = data?.availableBytes ?? host.availableBytes
  const used = free === undefined ? undefined : Math.max(0, host.totalBytes - free)
  const pct = (n?: number) => (n === undefined ? '—' : Math.round(n) + '%')
  const rate = (n?: number) => (n === undefined ? '—' : formatFileSize(n) + '/s')
  const cpuValues = history.map((h) => h.cpu).filter((n) => n !== undefined)
  const gpuValues = history.map((h) => h.gpu).filter((n) => n !== undefined)
  const npuPowerValues = history.map((h) => h.npuPowerWatts).filter((n) => n !== undefined)
  const watts = (n?: number) => (n === undefined ? '—' : n.toFixed(1) + ' W')
  const thermal = data?.thermal
  const hasSensorTemp = data?.cpuTemp !== undefined || data?.gpuTemp !== undefined
  const degrees = (value: number) =>
    t('settings.dependencies.localModels.machine.celsius', { value: Math.round(value) })
  const thermalText =
    !hasSensorTemp && thermal && thermal !== 'unknown'
      ? t(
          (
            {
              nominal: 'settings.dependencies.localModels.machine.nominal',
              fair: 'settings.dependencies.localModels.machine.fair',
              serious: 'settings.dependencies.localModels.machine.serious',
              critical: 'settings.dependencies.localModels.machine.critical'
            } as const
          )[thermal]
        )
      : undefined
  const ramLabel = unified
    ? t('settings.dependencies.localModels.machine.unified')
    : t('settings.dependencies.localModels.machine.memory')
  const backend = host.backend ? backends[host.backend] : undefined
  const small = (value: string) => (
    <span className="text-sm font-normal tracking-normal text-muted-foreground">{value}</span>
  )
  const name = host.cpu || host.gpu || t('settings.dependencies.localModels.machine.label')

  const activeModelMetrics =
    data?.modelMetrics && (!data.modelMetrics.modelId || data.modelMetrics.modelId === residency?.id)
      ? data.modelMetrics
      : undefined
  const tpsSeries = recent.map(getGenerationTokensPerSecond).filter((v) => v !== undefined)
  const ttftSeries = recent.map((v) => v.timeFirstTokenMs).filter((v) => v !== null)
  const contextUsed =
    last && last.inputTokens !== undefined && last.outputTokens !== null
      ? last.inputTokens + last.outputTokens
      : undefined
  const contextTotal = last?.contextSize
  const cpuSeverity: Severity =
    (data?.cpu !== undefined && data.cpu >= 90) || (data?.cpuTemp !== undefined && data.cpuTemp >= 90)
      ? 'critical'
      : (data?.cpu !== undefined && data.cpu >= 75) || (data?.cpuTemp !== undefined && data.cpuTemp >= 75)
        ? 'warning'
        : 'normal'
  const gpuSeverity: Severity =
    (data?.gpu !== undefined && data.gpu >= 90) || (data?.gpuTemp !== undefined && data.gpuTemp >= 90)
      ? 'critical'
      : (data?.gpu !== undefined && data.gpu >= 75) || (data?.gpuTemp !== undefined && data.gpuTemp >= 75)
        ? 'warning'
        : 'normal'
  const ramUsedPct = used !== undefined && host.totalBytes > 0 ? (100 * used) / host.totalBytes : undefined
  const ramSeverity: Severity =
    ramUsedPct !== undefined && ramUsedPct >= 90
      ? 'critical'
      : ramUsedPct !== undefined && ramUsedPct >= 80
        ? 'warning'
        : 'normal'
  const diskUsedPct =
    disk !== undefined && data?.diskTotalBytes && data.diskTotalBytes > 0
      ? Math.min(100, Math.max(0, (100 * (data.diskTotalBytes - disk)) / data.diskTotalBytes))
      : undefined
  const diskSeverity: Severity =
    (disk !== undefined && disk < 10 * 1024 ** 3) || (diskUsedPct !== undefined && diskUsedPct >= 95)
      ? 'critical'
      : (disk !== undefined && disk < 30 * 1024 ** 3) || (diskUsedPct !== undefined && diskUsedPct >= 85)
        ? 'warning'
        : 'normal'

  return (
    <div ref={root} className="@container space-y-6 px-4 text-sm">
      {id && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="text-base font-semibold">{nameFor(id)}</h3>
            {residency ? (
              <span className="text-xs text-success">
                {residency.state === 'running'
                  ? t('settings.dependencies.localModels.running')
                  : residency.state === 'loading'
                    ? t('common.loading')
                    : t('settings.dependencies.localModels.loaded')}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">
                {t('settings.dependencies.localModels.machine.recent')}
              </span>
            )}
            {session && (
              <span className="ms-auto text-xs text-muted-foreground">
                {session.engine} {session.backend && backends[session.backend]}
              </span>
            )}
          </div>
          <div className="border-t border-border/70">
            <MetricRow
              title={t('settings.usage.table.tps')}
              icon={Gauge}
              tone="text-success"
              value={tps === undefined ? '—' : t('settings.usage.table.tpsValue', { value: tps.toFixed(1) })}
              plot={
                tpsSeries.length > 1 && (
                  <MetricSparkline values={tpsSeries} minRange={1} className="h-10 w-full text-success" />
                )
              }>
              <Facts
                items={[
                  [
                    t('settings.dependencies.localModels.machine.average'),
                    tpsSeries.length > 1
                      ? t('settings.usage.table.tpsValue', {
                          value: (tpsSeries.reduce((a, b) => a + b, 0) / tpsSeries.length).toFixed(1)
                        })
                      : '—'
                  ],
                  [
                    t('settings.dependencies.localModels.machine.peak'),
                    tpsSeries.length > 1
                      ? t('settings.usage.table.tpsValue', { value: Math.max(...tpsSeries).toFixed(1) })
                      : '—'
                  ]
                ]}
              />
            </MetricRow>
            <MetricRow
              title={t('settings.usage.table.ttft')}
              icon={Timer}
              tone="text-chart-2"
              value={last?.timeFirstTokenMs == null ? '—' : Math.round(last.timeFirstTokenMs) + ' ms'}
              plot={
                ttftSeries.length > 1 && (
                  <MetricSparkline values={ttftSeries} minRange={1} className="h-10 w-full text-chart-2" />
                )
              }>
              <Facts
                items={[
                  [
                    t('settings.dependencies.localModels.machine.loadTime'),
                    session?.loadMs !== undefined ? Math.round(session.loadMs) + ' ms' : '—'
                  ],
                  [
                    t('settings.dependencies.localModels.machine.peak'),
                    ttftSeries.length > 1 ? Math.round(Math.max(...ttftSeries)) + ' ms' : '—'
                  ]
                ]}
              />
            </MetricRow>
            <MetricRow
              title={t('agent.right_pane.info.context')}
              icon={Layers}
              tone="text-chart-4"
              value={
                contextUsed !== undefined && contextTotal !== undefined ? (
                  <>
                    {contextUsed.toLocaleString()} {small('/ ' + contextTotal.toLocaleString())}
                  </>
                ) : (
                  '—'
                )
              }
              plot={
                contextUsed !== undefined &&
                contextTotal !== undefined &&
                contextTotal > 0 && (
                  <UsageBar
                    label={t('agent.right_pane.info.context')}
                    value={contextUsed}
                    total={contextTotal}
                    tone="text-chart-4"
                  />
                )
              }>
              <Facts
                items={[
                  [t('settings.usage.local.inputTokens'), last?.inputTokens?.toLocaleString() ?? '—'],
                  [
                    t('settings.usage.local.outputTokens'),
                    last?.outputTokens != null ? last.outputTokens.toLocaleString() : '—'
                  ]
                ]}
              />
            </MetricRow>
          </div>
        </section>
      )}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <Chip brand={brand} name={name} />
          <div className="min-w-0">
            <h3 className="text-base font-semibold">{name}</h3>
            <div className="text-xs text-muted-foreground">
              {[
                platforms[host.platform] ?? host.platform,
                host.arch,
                data?.cores && t('settings.dependencies.localModels.machine.cores', { count: data.cores })
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
          {thermalText && (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Thermometer className="size-3.5" aria-hidden />
              {t('settings.dependencies.localModels.machine.temperature')} {thermalText}
            </span>
          )}
          {backend && (
            <span
              className="ms-auto text-xs text-muted-foreground"
              title={t('settings.dependencies.localModels.machine.backend')}>
              {backend}
            </span>
          )}
          {error && (
            <Button variant="outline" size="sm" onClick={() => void mutate()}>
              {t('common.retry')}
            </Button>
          )}
        </div>
        <div className="border-t border-border/70">
          <MetricRow
            title="CPU"
            hint={data?.cpuTemp !== undefined ? degrees(data.cpuTemp) : undefined}
            hintTone={tempTone(data?.cpuTemp)}
            icon={Cpu}
            tone="text-chart-1"
            severity={cpuSeverity}
            value={pct(data?.cpu)}
            plot={data?.cpu !== undefined && plot('cpu', severityToneClass[cpuSeverity] ?? 'text-chart-1')}>
            <Facts
              items={[
                ...(activeModelMetrics?.cpu !== undefined
                  ? [[t('common.model'), pct(activeModelMetrics.cpu)] as [string, string]]
                  : []),
                [t('settings.dependencies.localModels.machine.user'), pct(data?.cpuUser)],
                [t('settings.dependencies.localModels.machine.system'), pct(data?.cpuSystem)],
                [
                  t('settings.dependencies.localModels.machine.peak'),
                  cpuValues.length ? pct(Math.max(...cpuValues)) : '—'
                ]
              ]}
            />
          </MetricRow>
          {(host.gpu || data?.gpu !== undefined || host.vram) && (
            <MetricRow
              title="GPU"
              icon={Box}
              tone="text-chart-5"
              severity={gpuSeverity}
              hint={data?.gpuTemp !== undefined ? degrees(data.gpuTemp) : host.gpu !== name ? host.gpu : undefined}
              hintTone={tempTone(data?.gpuTemp)}
              value={pct(data?.gpu)}
              plot={data?.gpu !== undefined && plot('gpu', severityToneClass[gpuSeverity] ?? 'text-chart-5')}>
              {(gpuValues.length > 0 || activeModelMetrics?.gpu !== undefined) && (
                <Facts
                  items={[
                    ...(activeModelMetrics?.gpu !== undefined
                      ? [[t('common.model'), pct(activeModelMetrics.gpu)] as [string, string]]
                      : []),
                    ...(data?.gpuBytes !== undefined
                      ? [
                          [t('settings.dependencies.localModels.machine.ram'), formatFileSize(data.gpuBytes)] as [
                            string,
                            string
                          ]
                        ]
                      : []),
                    ...(gpuValues.length > 0
                      ? [
                          [
                            t('settings.dependencies.localModels.machine.average'),
                            pct(gpuValues.reduce((a, b) => a + b, 0) / gpuValues.length)
                          ] as [string, string],
                          [t('settings.dependencies.localModels.machine.peak'), pct(Math.max(...gpuValues))] as [
                            string,
                            string
                          ]
                        ]
                      : [])
                  ]}
                />
              )}
              {host.vram && (
                <Memory
                  label={
                    vramFree === undefined
                      ? t('settings.dependencies.localModels.machine.vram')
                      : t('settings.dependencies.localModels.machine.freeVram')
                  }
                  free={vramFree}
                  total={host.vram.totalBytes}
                />
              )}
            </MetricRow>
          )}
          <MetricRow
            title={t('settings.dependencies.localModels.machine.ram')}
            icon={MemoryStick}
            tone="text-chart-4"
            severity={ramSeverity}
            value={
              <>
                {used === undefined ? '—' : formatFileSize(used)} {small('/ ' + formatFileSize(host.totalBytes))}
              </>
            }
            plot={free !== undefined && plot('availableBytes', severityToneClass[ramSeverity] ?? 'text-chart-4')}>
            {free !== undefined && (
              <>
                <Facts
                  items={[
                    ...(activeModelMetrics?.memoryBytes !== undefined
                      ? [[t('common.model'), formatFileSize(activeModelMetrics.memoryBytes)] as [string, string]]
                      : []),
                    [ramLabel, formatFileSize(free)]
                  ]}
                />
                <Progress
                  aria-label={ramLabel}
                  className="sr-only"
                  value={Math.min(free, host.totalBytes)}
                  max={host.totalBytes}
                />
              </>
            )}
          </MetricRow>
          <MetricRow
            title={t('settings.dependencies.localModels.machine.storage')}
            icon={HardDrive}
            tone="text-chart-2"
            severity={diskSeverity}
            hint={t('settings.dependencies.localModels.machine.disk')}
            value={
              <>
                {disk === undefined ? '—' : formatFileSize(disk)}{' '}
                {data?.diskTotalBytes ? small('/ ' + formatFileSize(data.diskTotalBytes)) : null}
              </>
            }
            plot={
              diskUsedPct !== undefined && (
                <UsageBar
                  label={t('settings.dependencies.localModels.machine.storage')}
                  value={diskUsedPct}
                  total={100}
                  tone={severityToneClass[diskSeverity] ?? 'text-chart-2'}
                />
              )
            }>
            {(data?.readBps !== undefined || data?.writeBps !== undefined) && (
              <Facts
                items={[
                  [t('settings.dependencies.localModels.machine.read'), rate(data.readBps)],
                  [t('settings.dependencies.localModels.machine.write'), rate(data.writeBps)]
                ]}
              />
            )}
          </MetricRow>
          {host.npu && (
            <MetricRow
              title={t('settings.dependencies.localModels.machine.npu')}
              hint={
                session?.placement === 'split' ? 'GPU + NPU' : data?.npuPowerWatts !== undefined ? host.npu : undefined
              }
              icon={CircuitBoard}
              tone="text-chart-3"
              inlineValue={data?.npuPowerWatts === undefined}
              value={data?.npuPowerWatts !== undefined ? watts(data.npuPowerWatts) : host.npu}
              plot={data?.npuPowerWatts !== undefined ? plot('npuPowerWatts', 'text-chart-3') : undefined}>
              {data?.npuPowerWatts !== undefined ? (
                <Facts
                  items={[
                    ...(data.npuReadBps !== undefined
                      ? [
                          [t('settings.dependencies.localModels.machine.read'), rate(data.npuReadBps)] as [
                            string,
                            string
                          ]
                        ]
                      : []),
                    ...(data.npuWriteBps !== undefined
                      ? [
                          [t('settings.dependencies.localModels.machine.write'), rate(data.npuWriteBps)] as [
                            string,
                            string
                          ]
                        ]
                      : []),
                    [
                      t('settings.dependencies.localModels.machine.peak'),
                      npuPowerValues.length ? watts(Math.max(...npuPowerValues)) : '—'
                    ]
                  ]}
                />
              ) : (
                <span className="block text-end text-muted-foreground">
                  {t('settings.dependencies.localModels.machine.noUtilization')}
                </span>
              )}
            </MetricRow>
          )}
        </div>
        {session?.fallbackReason && (
          <p className="flex items-start gap-1.5 rounded-md bg-warning-subtle px-2 py-1.5 text-warning-subtle-foreground">
            <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
            {t('settings.dependencies.localModels.engine.fallback')}
          </p>
        )}
      </section>
    </div>
  )
}
