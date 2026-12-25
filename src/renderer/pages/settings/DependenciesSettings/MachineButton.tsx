import { ChevronDown, CircleAlert, Cpu } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Label, Popover, PopoverContent, PopoverTrigger, Progress, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import amd from '@renderer/assets/images/dependencies/amd.svg'
import apple from '@renderer/assets/images/dependencies/apple.svg'
import intel from '@renderer/assets/images/dependencies/intel.svg'
import nvidia from '@renderer/assets/images/dependencies/nvidia.svg'
import snapdragon from '@renderer/assets/images/dependencies/snapdragon.svg'
import { MetricSparkline } from '@renderer/components/SettingsPrimitives'
import { useLocalRuntimeInfo } from '@renderer/hooks/useLocalModelCatalog'
import { ipcApi } from '@renderer/ipc'
import { formatFileSize } from '@renderer/utils/file'
import { cn } from '@renderer/utils/style'
import type { OutputFor } from '@shared/ipc/types'

type Host = OutputFor<'local_model.list'>['host']
type RuntimeInfo = OutputFor<'local_model.get_runtime_info'>
const logger = loggerService.withContext('MachineButton')
const platforms: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }
export const backends = {
  metal: 'Metal',
  cuda: 'CUDA',
  vulkan: 'Vulkan',
  cpu: 'CPU',
  coreml: 'Core ML',
  directml: 'DirectML'
}
const runtimeNames = {
  'node-llama-cpp': 'node-llama-cpp',
  'llama-server': 'llama.cpp (llama-server)',
  'onnxruntime-node': 'ONNX Runtime',
  'mlx-node': 'MLX',
  'sherpa-onnx': 'Sherpa-ONNX'
} satisfies Record<RuntimeInfo['runtimes'][number]['id'], string>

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
        'flex size-11 shrink-0 items-center justify-center gap-px rounded-xl border border-border-subtle font-semibold text-xs',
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

function LiveMemory({ label, host }: { label: string; host: Host }) {
  const [samples, setSamples] = useState<number[]>([])
  useSWR('local_model.get_available_memory', () => ipcApi.request('local_model.get_available_memory'), {
    refreshInterval: samples.length ? SAMPLE_INTERVAL_MS : 0,
    dedupingInterval: 0,
    refreshWhenOffline: true,
    revalidateOnReconnect: false,
    focusThrottleInterval: 0,
    isVisible: () => !document.hidden,
    onSuccess(bytes) {
      if (Number.isFinite(bytes)) setSamples((prev) => [...prev.slice(1 - HISTORY_SIZE), bytes])
    },
    onError: (error) => logger.warn('Failed to read available memory', error)
  })
  return <Memory label={label} free={samples.at(-1) ?? host.availableBytes} total={host.totalBytes} samples={samples} />
}

function Memory({ label, free, total, samples }: { label: string; free?: number; total: number; samples?: number[] }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3">
        <span>{label}</span>
        {samples && (
          <div className="flex h-5 min-w-0 flex-1 justify-end">
            {samples.length > 1 && (
              <MetricSparkline
                values={samples}
                minRange={512 * 1024 ** 2}
                className="h-5 w-20 max-w-full text-success"
              />
            )}
          </div>
        )}
        <span className="shrink-0 font-medium tabular-nums">
          {free !== undefined && <>{formatFileSize(free)} / </>}
          {formatFileSize(total)}
        </span>
      </div>
      {free !== undefined && total > 0 && (
        <Progress
          aria-label={label}
          value={free}
          max={total}
          className="h-1.5 bg-muted [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-success"
        />
      )}
    </div>
  )
}

type MachineProps = { host: Host; session?: NonNullable<OutputFor<'local_model.get_loaded_models'>>['session'] }

function Advanced({ host, session }: MachineProps) {
  const { t } = useTranslation()
  const id = useId()
  const [enabled, setEnabled] = usePreference('feature.local_model.hardware_acceleration.enabled')
  const { data: info, error, mutate } = useLocalRuntimeInfo()
  const active = info?.activeChat
  const chatBackends = host.engines
    .filter((engine) => engine.status !== 'notApplicable')
    .map((engine) => engine.backend)
  if (session?.backend && !chatBackends.includes(session.backend)) chatBackends.push(session.backend)
  const row = (label: string, value: string) => (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 wrap-anywhere text-right">{value}</dd>
    </div>
  )
  return (
    <div className="space-y-3 pb-4">
      <dl className="space-y-2">
        {host.cpu && row(t('settings.dependencies.localModels.machine.cpu'), host.cpu)}
        {host.gpu && host.gpu !== host.cpu && row(t('settings.dependencies.localModels.machine.gpu'), host.gpu)}
        {host.npu && row(t('settings.dependencies.localModels.machine.npu'), host.npu)}
        {chatBackends.length > 0 &&
          row(
            t('settings.dependencies.localModels.machine.backend'),
            chatBackends.map((backend) => backends[backend]).join(' · ')
          )}
      </dl>
      {active && (
        <dl className="space-y-2 border-t border-border-subtle pt-3 tabular-nums">
          {row(t('settings.dependencies.localModels.machine.loaded'), active.modelId)}
          {row(
            active.engine === 'mlx'
              ? 'MLX'
              : active.engine === 'ryzen-hybrid-bridge'
                ? 'Ryzen Hybrid Bridge'
                : 'llama.cpp',
            backends[active.backend]
          )}
          {active.effectiveContextSize !== undefined &&
            row(t('models.detail.context_window'), active.effectiveContextSize.toLocaleString())}
          {row(t('settings.dependencies.localModels.plan.slots'), String(active.slots))}
          {active.gpuLayers !== undefined &&
            row(t('settings.dependencies.localModels.machine.gpuLayers'), String(active.gpuLayers))}
          {active.firstTokenMs !== undefined &&
            row(
              t('settings.dependencies.localModels.machine.firstToken'),
              active.firstTokenMs < 1000
                ? active.firstTokenMs + ' ms'
                : (active.firstTokenMs / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' s'
            )}
          {active.tokensPerSecond !== undefined &&
            row(t('settings.dependencies.localModels.machine.speed'), active.tokensPerSecond + ' tok/s')}
        </dl>
      )}
      {error && (
        <Button variant="outline" size="sm" onClick={() => void mutate()}>
          {t('common.retry')}
        </Button>
      )}
      {info && info.onnxProvider !== 'cpu' && (
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor={id} className="font-normal text-xs">
            {t('settings.dependencies.localModels.acceleration.label')}
          </Label>
          <Switch id={id} checked={enabled} onCheckedChange={(value) => void setEnabled(value)} />
        </div>
      )}
      {info && info.runtimes.length > 0 && (
        <div className="space-y-2 border-border-subtle border-t pt-3">
          <h4 className="font-medium">{t('settings.dependencies.localModels.machine.runtimes')}</h4>
          {info.runtimes.map(({ id, installed }) => (
            <div key={id} className="flex items-center gap-2">
              <span className="flex-1">{runtimeNames[id]}</span>
              {installed && id === 'onnxruntime-node' && (
                <span className="text-muted-foreground">{backends[enabled ? info.onnxProvider : 'cpu']}</span>
              )}
              {installed && session?.backend && id === session.engine && (
                <span className="text-muted-foreground">{backends[session.backend]}</span>
              )}
              <span className={cn(!installed && 'text-muted-foreground')}>
                {installed
                  ? t('settings.dependencies.localModels.machine.installed')
                  : t('settings.dependencies.localModels.machine.notInstalled')}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function MachineButton({ host, session }: MachineProps) {
  const { t } = useTranslation()
  const [advanced, setAdvanced] = useState(false)
  const brand = host.cpu ? cpuBrand(host.cpu) : host.gpuVendor
  const unified = host.platform === 'darwin' && host.arch === 'arm64'
  const gpu = host.cpu && !unified && host.gpu !== host.cpu ? host.gpu : undefined
  const name = host.cpu || host.gpu || t('settings.dependencies.localModels.machine.label')
  return (
    <Popover
      onOpenChange={(open) => {
        if (!open) setAdvanced(false)
      }}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 max-w-80 gap-2 font-normal text-muted-foreground">
          {brand ? (
            <span
              aria-hidden="true"
              className={cn('size-4 shrink-0 bg-foreground', (brand === 'amd' || brand === 'intel') && 'w-6')}
              style={{ mask: `url("${badges[brand][0]}") center / cover no-repeat` }}
            />
          ) : (
            <Cpu aria-hidden="true" className="size-3.5" />
          )}
          <span className="sr-only">{t('settings.dependencies.localModels.machine.label')}</span>
          <span className="truncate font-medium text-foreground">{name}</span>
          <span className="shrink-0">{formatFileSize(host.totalBytes)}</span>
          <ChevronDown aria-hidden="true" className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="max-h-[var(--radix-popover-content-available-height)] w-88 max-w-[calc(100vw-2rem)] space-y-4 overflow-y-auto pb-0 text-xs">
        <div className="flex items-center gap-3">
          <Chip brand={brand} name={name} />
          <div className="min-w-0 wrap-anywhere">
            <div className="font-semibold text-base">{name}</div>
            <div className="text-muted-foreground">
              {platforms[host.platform] ?? host.platform} · {host.arch}
            </div>
          </div>
        </div>
        {gpu && (
          <div className="flex items-center gap-3">
            <Chip brand={host.gpuVendor} name={gpu} />
            <div className="min-w-0 wrap-anywhere font-medium text-sm">{gpu}</div>
          </div>
        )}
        <LiveMemory
          label={
            unified
              ? t('settings.dependencies.localModels.machine.unified')
              : t('settings.dependencies.localModels.machine.memory')
          }
          host={host}
        />
        {host.vram && (
          <Memory
            label={
              host.vram.freeBytes === undefined
                ? t('settings.dependencies.localModels.machine.vram')
                : t('settings.dependencies.localModels.machine.freeVram')
            }
            free={host.vram.freeBytes}
            total={host.vram.totalBytes}
          />
        )}
        {host.diskFreeBytes !== undefined && (
          <div className="flex justify-between gap-2">
            <span>{t('settings.dependencies.localModels.machine.disk')}</span>
            <span className="font-medium tabular-nums">{formatFileSize(host.diskFreeBytes)}</span>
          </div>
        )}
        {session?.fallbackReason && (
          <p className="flex items-start gap-1.5 rounded-md bg-warning-subtle px-2 py-1.5 text-warning-subtle-foreground">
            <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
            {t('settings.dependencies.localModels.engine.fallback')}
          </p>
        )}
        <div className="border-border-subtle border-t">
          <Button
            variant="ghost"
            size="sm"
            className="my-1 h-9 w-full justify-between px-0 text-muted-foreground text-xs hover:bg-transparent hover:text-foreground focus-visible:bg-transparent focus-visible:text-foreground"
            aria-expanded={advanced}
            onClick={() => setAdvanced(!advanced)}>
            {t('settings.dependencies.localModels.machine.advanced')}
            <ChevronDown aria-hidden="true" className={cn('size-4', !advanced && '-rotate-90')} />
          </Button>
          {advanced && <Advanced host={host} session={session} />}
        </div>
      </PopoverContent>
    </Popover>
  )
}
