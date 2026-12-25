import { CircleAlert, Cpu } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Skeleton, Label, Progress, Switch } from '@cherrystudio/ui'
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
import { getGenerationTokensPerSecond } from '@renderer/utils/generationSpeed'
import { cn } from '@renderer/utils/style'
import type { OutputFor } from '@shared/ipc/types'

type Host = OutputFor<'local_model.list'>['host']
type RuntimeInfo = OutputFor<'local_model.get_runtime_info'>
const logger = loggerService.withContext('LocalModelPanels')
const platforms: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }
const backends = { metal: 'Metal', cuda: 'CUDA', vulkan: 'Vulkan', cpu: 'CPU', coreml: 'Core ML', directml: 'DirectML' }
const runtimeNames = {
  'node-llama-cpp': 'llama.cpp',
  'llama-server': 'llama-server',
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

function Memory({
  label,
  free,
  total,
  samples,
  tokens
}: {
  tokens?: boolean
  label: string
  free?: number
  total: number
  samples?: number[]
}) {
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

export function RuntimeList({ session }: Pick<MachineProps, 'session'>) {
  const { t } = useTranslation()
  const id = useId()
  const [enabled, setEnabled] = usePreference('feature.local_model.hardware_acceleration.enabled')
  const { data: info, error, mutate } = useLocalRuntimeInfo()
  return (
    <div className="space-y-3 text-sm">
      {!info && !error && <Skeleton className="h-24" />}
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
        <div className="space-y-3">
          {info.runtimes.map(({ id, installed, version }) => (
            <div key={id} className="flex items-center gap-2">
              <span className="flex-1">{runtimeNames[id]}</span>
              {installed && version && <span className="text-muted-foreground">v{version}</span>}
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

type Sample = OutputFor<'local_model.get_monitor'>
type Reading = Pick<Sample, 'cpu' | 'gpu' | 'availableBytes' | 'vramFreeBytes'>
function Metric({ label, value, values }: { label: string; value: string; values?: number[] }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="ms-auto">
        {values && values.length > 1 && (
          <MetricSparkline values={values} minRange={1} className="h-6 w-24 max-w-full text-success" />
        )}
      </span>
      <span className="font-medium tabular-nums">{value}</span>
    </div>
  )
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
  const [history, setHistory] = useState<Reading[]>([])
  const { data, error, mutate } = useSWR('local_model.get_monitor', () => ipcApi.request('local_model.get_monitor'), {
    refreshInterval: history.length ? SAMPLE_INTERVAL_MS : 0,
    dedupingInterval: 0,
    refreshWhenOffline: true,
    revalidateOnReconnect: false,
    focusThrottleInterval: 0,
    isVisible: () => !document.hidden,
    onSuccess(sample) {
      if (!sample) return
      const { cpu, gpu, availableBytes, vramFreeBytes } = sample
      setHistory((prev) => [...prev.slice(1 - HISTORY_SIZE), { cpu, gpu, availableBytes, vramFreeBytes }])
    },
    onError: (err) => logger.warn('Failed to sample local hardware', err)
  })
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
  const gpu = host.cpu && host.vram && host.gpu !== host.cpu ? host.gpu : undefined
  const name = host.cpu || host.gpu || t('settings.dependencies.localModels.machine.label')

  return (
    <div className="space-y-7 text-sm">
      <section className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="font-semibold text-base">
            {residency ? nameFor(residency.id) : t('settings.dependencies.localModels.machine.idle')}
          </h3>
          {residency && (
            <span className="text-success">
              {residency.state === 'running'
                ? t('settings.dependencies.localModels.running')
                : residency.state === 'loading'
                  ? t('common.loading')
                  : t('settings.dependencies.localModels.loaded')}
            </span>
          )}
          {session && (
            <span className="ms-auto">
              {session.engine} {session.backend && backends[session.backend]}
            </span>
          )}
        </div>
        {session?.loadMs !== undefined && (
          <Metric
            label={t('settings.dependencies.localModels.machine.loadTime')}
            value={Math.round(session.loadMs) + ' ms'}
          />
        )}
        {last && (
          <>
            <h4 className="font-medium">
              {t('settings.dependencies.localModels.machine.recent')} {!residency && nameFor(last.id)}
            </h4>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,19rem),1fr))] gap-x-10 gap-y-3">
              <Metric
                label={t('settings.usage.table.tps')}
                value={tps === undefined ? '—' : t('settings.usage.table.tpsValue', { value: tps.toFixed(1) })}
                values={recent.map(getGenerationTokensPerSecond).filter((v) => v !== undefined)}
              />
              <Metric
                label={t('settings.usage.table.ttft')}
                value={last.timeFirstTokenMs === null ? '—' : Math.round(last.timeFirstTokenMs) + ' ms'}
                values={recent.map((v) => v.timeFirstTokenMs).filter((v) => v !== null)}
              />
              <Metric label={t('settings.usage.local.inputTokens')} value={last.inputTokens?.toLocaleString() ?? '—'} />
              <Metric
                label={t('settings.usage.local.outputTokens')}
                value={last.outputTokens?.toLocaleString() ?? '—'}
              />
            </div>
            {last.inputTokens !== undefined && last.outputTokens !== null && (
              <Memory
                label={t('agent.right_pane.info.context')}
                free={last.inputTokens + last.outputTokens}
                total={last.contextSize}
                tokens
              />
            )}
          </>
        )}
      </section>
      <section className="space-y-4 border-border-subtle border-t pt-5">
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

        {host.gpu && !gpu && host.gpu !== name && (
          <Metric label={t('settings.dependencies.localModels.machine.gpu')} value={host.gpu} />
        )}
        {host.npu && <Metric label={t('settings.dependencies.localModels.machine.npu')} value={host.npu} />}
        {host.backends.length > 0 && (
          <Metric
            label={t('settings.dependencies.localModels.machine.backend')}
            value={host.backends.map((key) => backends[key]).join(', ')}
          />
        )}
        {error && (
          <Button variant="outline" size="sm" onClick={() => void mutate()}>
            {t('common.retry')}
          </Button>
        )}
        {(['cpu', 'gpu'] as const).map(
          (key) =>
            data?.[key] !== undefined && (
              <Metric
                key={key}
                label={key.toUpperCase()}
                value={Math.round(data[key]) + '%'}
                values={history.map((s) => s[key]).filter((v) => v !== undefined)}
              />
            )
        )}
        <Memory
          label={
            unified
              ? t('settings.dependencies.localModels.machine.unified')
              : t('settings.dependencies.localModels.machine.memory')
          }
          free={data?.availableBytes ?? host.availableBytes}
          total={host.totalBytes}
          samples={history.map((s) => s.availableBytes)}
        />
        {host.vram && (
          <Memory
            label={
              vramFree === undefined
                ? t('settings.dependencies.localModels.machine.vram')
                : t('settings.dependencies.localModels.machine.freeVram')
            }
            free={vramFree}
            samples={history.map((s) => s.vramFreeBytes).filter((v) => v !== undefined)}
            total={host.vram.totalBytes}
          />
        )}
        {disk !== undefined && (
          <div className="flex justify-between gap-2">
            <span>{t('settings.dependencies.localModels.machine.disk')}</span>
            <span className="font-medium tabular-nums">{formatFileSize(disk)}</span>
          </div>
        )}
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
