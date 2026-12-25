import {
  CircleAlert,
  Cpu,
  Box,
  FolderOpen,
  HardDrive,
  MemoryStick,
  RefreshCw,
  Thermometer,
  CircuitBoard,
  type LucideIcon
} from 'lucide-react'
import { useId, useState, useEffect, useRef, useCallback, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Skeleton, Label, Progress, Switch, Tooltip } from '@cherrystudio/ui'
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
import { toast } from '@renderer/services/toast'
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
  const id = useId()
  const [enabled, setEnabled] = usePreference('feature.local_model.hardware_acceleration.enabled')
  const { data: info, error, mutate } = useLocalRuntimeInfo()
  const [updatingId, setUpdatingId] = useState<string | null>(null)
  const updateRuntime = async (runtimeId: RuntimeInfo['runtimes'][number]['id']) => {
    setUpdatingId(runtimeId)
    try {
      await ipcApi.request('local_model.update_shared_runtime', { id: runtimeId })
      await mutate()
      onUpdated?.()
    } catch (err) {
      logger.warn('Failed to update shared runtime', err as Error)
      toast.error(t('common.error'))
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
          {info.runtimes.map(({ id: runtimeId, installed, version, availableVersion }) => (
            <div key={runtimeId} className="flex items-center gap-2">
              <span className="flex-1">{runtimeNames[runtimeId]}</span>
              {installed && version && (
                <span className="text-muted-foreground">
                  v{version}
                  {availableVersion && availableVersion !== version && ` → v${availableVersion}`}
                </span>
              )}
              {installed && runtimeId === 'onnxruntime-node' && (
                <span className="text-muted-foreground">{backends[enabled ? info.onnxProvider : 'cpu']}</span>
              )}
              {installed && session?.backend && runtimeId === session.engine && (
                <span className="text-muted-foreground">{backends[session.backend]}</span>
              )}
              {installed && availableVersion && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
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
                <span className={cn(!installed && 'text-muted-foreground')}>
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
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

type Sample = OutputFor<'local_model.get_monitor'>
type Reading = Pick<Sample, 'cpu' | 'gpu' | 'availableBytes'>
function HardwareCard({
  title,
  icon: Icon,
  tone,
  value,
  hint,
  children,
  plot
}: {
  title: string
  icon: LucideIcon
  tone: string
  value: ReactNode
  hint?: string
  children?: ReactNode
  plot?: ReactNode
}) {
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border-subtle bg-card p-4">
      <div className="flex items-center gap-2">
        <div className={cn('grid size-7 shrink-0 place-items-center rounded-lg bg-current/10', tone)}>
          <Icon aria-hidden className="size-4" />
        </div>
        <h4 className="font-semibold">{title}</h4>
        {hint && (
          <span className="ms-auto truncate text-muted-foreground text-xs" title={hint}>
            {hint}
          </span>
        )}
      </div>
      <div className="text-balance font-semibold text-2xl tabular-nums tracking-tight">{value}</div>
      <div className="flex flex-1 flex-col justify-end gap-2">{children}</div>
      {plot}
    </section>
  )
}
function Facts({ items }: { items: [string, string][] }) {
  return (
    <dl className="flex flex-wrap justify-between gap-2 text-xs">
      {items.map(([key, value]) => (
        <div key={key}>
          <dt className="text-muted-foreground">{key}</dt>
          <dd className="mt-0.5 font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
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
    (key: keyof Reading) =>
      history.map((row) => (key === 'availableBytes' ? 1 - row.availableBytes / total : (row[key] ?? 0) / 100)),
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
      <canvas width={600} height={100} aria-hidden data-trend={key} className={cn('h-10 w-full', tone)} />
    )
  return { root, plot }
}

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
  const readings = useRef<Reading[]>([])
  const { data, error, mutate } = useSWR(
    'local_model.get_monitor',
    async () => {
      const sample = await ipcApi.request('local_model.get_monitor')
      if (!sample) return
      const { cpu, gpu, availableBytes } = sample
      const history = [...readings.current.slice(1 - HISTORY_SIZE), { cpu, gpu, availableBytes }]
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
  const thermal = data?.thermal
  const degrees = (value: number) => Math.round(value) + ' °C'
  const thermalText =
    thermal && thermal !== 'unknown'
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
  const backend = host.backends.map((key) => backends[key]).join(', ')
  const small = (value: string) => (
    <span className="font-normal text-muted-foreground text-sm tracking-normal">{value}</span>
  )
  const name = host.cpu || host.gpu || t('settings.dependencies.localModels.machine.label')

  return (
    <div className="space-y-5 ps-4 text-sm">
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
      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <Chip brand={brand} name={name} />
          <div className="min-w-0">
            <h3 className="font-semibold text-base">{name}</h3>
            <div className="text-muted-foreground text-xs">
              {platforms[host.platform] ?? host.platform} · {host.arch}
            </div>
          </div>
          {thermalText && (
            <span className="inline-flex items-center gap-1 text-muted-foreground text-xs">
              <Thermometer className="size-3.5" aria-hidden />
              {t('settings.dependencies.localModels.machine.temperature')} {thermalText}
            </span>
          )}
          {backend && (
            <span
              className="ms-auto text-muted-foreground text-xs"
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
        <div ref={root} className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,max(30%,15rem)),1fr))] gap-3">
          <HardwareCard
            title="CPU"
            hint={[data?.cores && '× ' + data.cores, data?.cpuTemp !== undefined && degrees(data.cpuTemp)]
              .filter(Boolean)
              .join('  ')}
            icon={Cpu}
            tone="text-chart-1"
            value={pct(data?.cpu)}
            plot={data?.cpu !== undefined && plot('cpu', 'text-chart-1')}>
            <Facts
              items={[
                [t('settings.dependencies.localModels.machine.user'), pct(data?.cpuUser)],
                [t('settings.dependencies.localModels.machine.system'), pct(data?.cpuSystem)],
                [
                  t('settings.dependencies.localModels.machine.peak'),
                  cpuValues.length ? pct(Math.max(...cpuValues)) : '—'
                ]
              ]}
            />
          </HardwareCard>
          {(host.gpu || data?.gpu !== undefined || host.vram) && (
            <HardwareCard
              title="GPU"
              icon={Box}
              tone="text-chart-5"
              hint={data?.gpuTemp !== undefined ? degrees(data.gpuTemp) : host.gpu !== name ? host.gpu : undefined}
              value={pct(data?.gpu)}
              plot={data?.gpu !== undefined && plot('gpu', 'text-chart-5')}>
              {gpuValues.length > 0 && (
                <Facts
                  items={[
                    ...(data?.gpuBytes !== undefined
                      ? [
                          [t('settings.dependencies.localModels.machine.ram'), formatFileSize(data.gpuBytes)] as [
                            string,
                            string
                          ]
                        ]
                      : []),
                    [
                      t('settings.dependencies.localModels.machine.average'),
                      pct(gpuValues.reduce((a, b) => a + b, 0) / gpuValues.length)
                    ],
                    [t('settings.dependencies.localModels.machine.peak'), pct(Math.max(...gpuValues))]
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
            </HardwareCard>
          )}
          <HardwareCard
            title={t('settings.dependencies.localModels.machine.ram')}
            icon={MemoryStick}
            tone="text-chart-4"
            value={
              <>
                {used === undefined ? '—' : formatFileSize(used)} {small('/ ' + formatFileSize(host.totalBytes))}
              </>
            }
            plot={free !== undefined && plot('availableBytes', 'text-chart-4')}>
            {free !== undefined && (
              <>
                <Facts items={[[ramLabel, formatFileSize(free)]]} />
                <Progress
                  aria-label={ramLabel}
                  className="sr-only"
                  value={Math.min(free, host.totalBytes)}
                  max={host.totalBytes}
                />
              </>
            )}
          </HardwareCard>
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,max(40%,15rem)),1fr))] gap-3">
          <HardwareCard
            title={t('settings.dependencies.localModels.machine.storage')}
            icon={HardDrive}
            tone="text-chart-2"
            hint={t('settings.dependencies.localModels.machine.disk')}
            value={
              <>
                {disk === undefined ? '—' : formatFileSize(disk)}{' '}
                {data?.diskTotalBytes ? small('/ ' + formatFileSize(data.diskTotalBytes)) : null}
              </>
            }>
            {disk !== undefined && !!data?.diskTotalBytes && (
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full bg-chart-2"
                  style={{ width: Math.min(100, (100 * disk) / data.diskTotalBytes) + '%' }}
                />
              </div>
            )}
            {(data?.readBps !== undefined || data?.writeBps !== undefined) && (
              <Facts
                items={[
                  [t('settings.dependencies.localModels.machine.read'), rate(data.readBps)],
                  [t('settings.dependencies.localModels.machine.write'), rate(data.writeBps)]
                ]}
              />
            )}
          </HardwareCard>
          {host.npu && (
            <HardwareCard
              title={t('settings.dependencies.localModels.machine.npu')}
              hint={session?.placement === 'split' ? 'GPU + NPU' : undefined}
              icon={CircuitBoard}
              tone="text-chart-3"
              value={<span className="text-lg">{host.npu}</span>}>
              <span className="text-muted-foreground text-xs">
                {t('settings.dependencies.localModels.machine.noUtilization')}
              </span>
            </HardwareCard>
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
