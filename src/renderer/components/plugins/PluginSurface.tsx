import { Ellipsis } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type { SurfacePlacement } from '@cherrystudio/protocol/plugin/surfaces'
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ItemMedia,
  itemVariants,
  NormalTooltip
} from '@cherrystudio/ui'
import { useWindow } from '@renderer/hooks/plugins/pluginScope'
import { ipcApi } from '@renderer/ipc'
import { formKey, type SurfaceReading, type SurfaceViews, type SurfaceGesture } from '@renderer/services/SurfaceViews'
import { formatWorkspaceEnvironmentName } from '@renderer/utils/agentPluginSlots'
import { getPluginI18nNamespace } from '@renderer/utils/pluginUi'
import { cn } from '@renderer/utils/style'
import { resolveSlotWorker, resolveWorkerView } from '@shared/utils/pluginSurfaces'
import type {
  PublishedDeclaration,
  SurfaceBindingInfo,
  SurfaceCommandResult,
  SurfaceInvocation
} from '@shared/utils/pluginSurfaces'
import { isWorkerAllowedInPlacement } from '@shared/utils/surfacePlacements'

import { PluginStatusIcon } from './PluginIcon'
import { SurfaceDocument, SurfaceGenUi } from './SurfaceDocument'

interface Props {
  views: SurfaceViews
  scope: AgentSessionScope
}
export function useSurfaceScope(scope: AgentSessionScope, pluginId: string) {
  const { i18n } = useTranslation()
  const locale = i18n.language || 'en-us'
  const { sessionId, workspaceId, workspacePath, environment } = scope
  const environmentId = environment?.id ?? null
  const own = environment?.pluginId === pluginId ? environment : undefined
  const provisionerId = own?.provisionerId
  const name = own?.name
  return useMemo(
    () => ({
      sessionId,
      workspaceId,
      workspacePath,
      environmentId,
      locale,
      environment: provisionerId && name ? { provisionerId, label: formatWorkspaceEnvironmentName(name) } : undefined
    }),
    [sessionId, workspaceId, workspacePath, environmentId, locale, provisionerId, name]
  )
}
function useReading({ views, scope }: Props, slot: string) {
  const source = useSurfaceScope(scope, views.pluginId)
  const subscribe = useCallback((notify: () => void) => views.subscribe(source, slot, notify), [views, source, slot])
  const current = () => views.current(source)
  const reading = useSyncExternalStore(subscribe, current)
  return { reading, current, source }
}

export function useSurfaceSetup(
  pluginId: string,
  generation: number,
  setup: PublishedDeclaration['setup'],
  settingsRevision?: number
) {
  const { t, i18n } = useTranslation(getPluginI18nNamespace(pluginId))
  const { t: local } = useTranslation()
  const locale = i18n.language || 'en-us'
  const { data, error, isValidating, mutate } = useSWR(
    setup ? ['plugin.surface.status', pluginId, generation, locale] : null,
    () => ipcApi.request('plugin.surface.status', { pluginId, generation, locale }),
    { shouldRetryOnError: false, revalidateOnFocus: false, revalidateOnReconnect: false }
  )
  const previous = useRef(settingsRevision)
  useEffect(() => {
    if (setup && previous.current !== settingsRevision) void mutate()
    previous.current = settingsRevision
  }, [settingsRevision, mutate, setup])
  useEffect(() => {
    if (!setup) return
    return ipcApi.on('plugin.surface.reset', (event) => {
      if (event.pluginId === pluginId && event.generation === generation) void mutate(undefined, { revalidate: true })
    })
  }, [pluginId, generation, setup, mutate])
  if (!setup) return { ready: true, content: null }
  const ready = !isValidating && !error && !!data?.ready
  const text = isValidating
    ? local('common.loading')
    : error || !data
      ? local('sidebar.resource_unavailable')
      : data.label
  return {
    ready,
    content: (
      <div className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg border p-3">
        <div role="status" className="min-w-0 flex-1 basis-52 text-sm wrap-anywhere">
          {!isValidating && !error && data?.content ? <SurfaceGenUi input={data.content} fallback={text} /> : text}
        </div>
        <Button type="button" variant="outline" size="sm" disabled={isValidating} onClick={() => void mutate()}>
          {t(setup.recheckKey)}
        </Button>
      </div>
    )
  }
}

export function SurfaceBadge({
  onActivate,
  slot = 'badge',
  ...props
}: Props & { slot?: string; onActivate?: (gesture: SurfaceGesture) => Promise<void> }) {
  const { reading, current, source } = useReading(props, slot)
  const badge = slot === 'badge' ? reading?.badge : reading?.contributions?.[slot]?.badge
  if (!reading || !badge) return null
  const ref = badge.actionRef
  const activate =
    !reading.failed && ref && onActivate
      ? () => {
          void onActivate({ ...reading.owner, revision: reading.revision, slot, ref }).catch(() =>
            props.views.retry(source, reading)
          )
        }
      : undefined
  const content = (
    <>
      {badge.icon && <PluginStatusIcon icon={badge.icon} className="size-3" />}
      <SurfaceGenUi input={badge.content} layout="badge" fallback={badge.label} />
    </>
  )
  // Short badges keep their intrinsic width. Long ones start with room for an icon and share the rest.
  return (
    <Badge
      asChild
      title={badge.label}
      aria-label={badge.label}
      variant={badge.content || badge.tone === 'neutral' || badge.tone === 'success' ? 'secondary' : badge.tone}
      className={cn(
        'h-4 max-w-[calc-size(max-content,min(size,7rem))] min-w-0 shrink grow basis-[calc-size(max-content,clamp(1.5rem,11rem_-_size,size))] px-1 py-0',
        badge.content
          ? 'rounded border-0 font-normal tabular-nums'
          : badge.tone === 'success' && 'bg-success-subtle text-success-subtle-foreground',
        activate &&
          'cursor-pointer hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring'
      )}>
      {activate ? (
        <button
          type="button"
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
          }}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey) return
            event.stopPropagation()
            if (current() === reading) activate()
          }}>
          {content}
        </button>
      ) : (
        <span role="img">{content}</span>
      )}
    </Badge>
  )
}

const rowTrailingTone = {
  default: 'text-foreground',
  muted: 'text-muted-foreground',
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-destructive'
} as const

type RowCommand = Extract<SurfaceBindingInfo, { kind: 'command' }>

function SurfaceRow({
  views,
  reading,
  slot,
  row,
  current,
  select,
  submit
}: {
  views: SurfaceViews
  reading: SurfaceReading
  slot: string
  row: NonNullable<SurfaceReading['summaryRow']>
  current: () => SurfaceReading | undefined
  select: (ref: string) => void
  submit: (ref: string, form: NonNullable<SurfaceInvocation['form']>) => Promise<SurfaceCommandResult>
}) {
  const { t } = useTranslation()
  const [submitting, setPending] = useState(false)
  const [openForRow, setOpenForRow] = useState<typeof row | null>(null)
  const locked = useSyncExternalStore(views.onWrite, () => views.busy(reading, slot))
  const pending = locked || submitting
  const [feedback, setFeedback] = useState<SurfaceCommandResult>()
  const busy = useRef(false)
  const mounted = useRef(true)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [reading])

  const bindings = useMemo(
    () => new Map(reading.bindings.filter((b) => b.slot === slot).map((b) => [b.ref, b])),
    [reading.bindings, slot]
  )
  const active = () => !pending && !busy.current && !reading.failed && current() === reading && mounted.current

  const dispatch = (ref: string) => {
    if (!active()) return
    const binding = bindings.get(ref)
    if (!binding) return
    if (binding.kind === 'command') {
      if (binding.disabled || binding.fields.length > 0) return
      void (async (command: RowCommand) => {
        busy.current = true
        setPending(true)
        setFeedback(undefined)
        const result = await submit(command.ref, { id: command.form, values: {} })
        if (!mounted.current) return
        setFeedback(result)
        busy.current = false
        setPending(false)
      })(binding)
      return
    }
    select(ref)
  }

  const canInvoke = (ref?: string) => {
    if (!ref || reading.failed || pending) return false
    const binding = bindings.get(ref)
    if (!binding) return false
    return binding.kind !== 'command' || (!binding.disabled && binding.fields.length === 0)
  }

  const primaryDisabled = !canInvoke(row.actionRef)
  const accessibleLabel = row.label ?? (row.subtitle ? `${row.title} ${row.subtitle}` : row.title)
  const primaryButton = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-label={accessibleLabel}
      title={!row.hint ? accessibleLabel : undefined}
      disabled={primaryDisabled}
      onClick={row.actionRef ? () => dispatch(row.actionRef!) : undefined}
      className={cn(
        itemVariants({ size: 'compact' }),
        'h-auto min-w-0 flex-1 justify-start px-2 text-left font-normal hover:bg-resource-list-row-hover focus-visible:bg-resource-list-row-hover'
      )}>
      {row.icon && (
        <ItemMedia variant="icon-compact">
          <PluginStatusIcon icon={row.icon} className="size-3.5" />
        </ItemMedia>
      )}
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="shrink-0 text-[13px] leading-5 font-normal text-foreground">{row.title}</span>
        {row.subtitle && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{row.subtitle}</span>}
      </span>
      {row.trailing && row.trailing.length > 0 && (
        <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums">
          {row.trailing.map((item, idx) => (
            <span key={idx} className={rowTrailingTone[item.tone ?? 'default']}>
              {item.text}
            </span>
          ))}
        </span>
      )}
    </Button>
  )

  return (
    <div className="min-w-0 px-1 py-1" aria-busy={pending}>
      <div className="flex min-w-0 items-center gap-1">
        {row.hint && !primaryDisabled ? (
          <NormalTooltip
            disableHoverableContent
            contentProps={{ className: 'w-50 max-w-(--radix-tooltip-content-available-width)' }}
            content={<SurfaceGenUi input={row.hint} />}>
            {primaryButton}
          </NormalTooltip>
        ) : (
          primaryButton
        )}
        {row.menu && (
          <DropdownMenu
            open={openForRow === row && !reading.failed}
            onOpenChange={(next) => setOpenForRow(next ? row : null)}>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={row.menu.label}
                disabled={reading.failed || pending}
                className="size-6 shrink-0 text-muted-foreground">
                <Ellipsis className="size-3.5" strokeWidth={1.5} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-36">
              {row.menu.items.map((item) => (
                <DropdownMenuItem
                  key={item.id}
                  disabled={item.disabled || !canInvoke(item.actionRef)}
                  onSelect={() => dispatch(item.actionRef)}>
                  {item.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {pending && (
        <p role="status" className="px-2 text-xs text-muted-foreground">
          {t('common.loading')}
        </p>
      )}
      {feedback && feedback.status !== 'success' && (
        <p role="alert" className="px-2 text-xs wrap-anywhere text-error">
          {feedback.message}
        </p>
      )}
    </div>
  )
}

export function SurfaceContent({
  views,
  scope,
  open,
  slot = 'summary',
  placement,
  viewId,
  renderSection,
  fallback
}: Props & {
  open: (gesture: SurfaceGesture) => Promise<void>
  slot?: string
  placement?: SurfacePlacement
  viewId?: string
  renderSection?: (content: ReactNode, count?: ReactNode) => ReactNode
  fallback?: ReactNode
}) {
  const { reading, current, source } = useReading({ views, scope }, slot)
  const windowApi = useWindow()
  const { t } = useTranslation()
  const active = useRef<typeof source | undefined>(undefined)
  useLayoutEffect(() => {
    active.current = source
    return () => {
      active.current = undefined
    }
  }, [source])
  const isLegacySlot = slot === 'summary' || slot === 'header'
  const entry = isLegacySlot ? undefined : reading?.contributions?.[slot]
  const row = slot === 'summary' ? reading?.summaryRow : entry?.row
  const doc = isLegacySlot ? reading?.[slot] : entry?.content
  const count = slot === 'summary' ? reading?.summaryCount : entry?.count
  if (!reading || (!row && !doc)) return fallback ?? null
  const submit = async (ref: string, form: NonNullable<SurfaceInvocation['form']>) => {
    const input = { ...reading.owner, revision: reading.revision, slot, ref, form }
    const response = await views.invoke(source, input).catch(() => undefined)
    const result =
      response?.kind === 'command' && response.result.status !== 'unknown'
        ? response.result
        : { status: 'unknown' as const, message: t('plugins.surface.unknown') }
    const latest = current()
    const latestDoc = isLegacySlot ? latest?.[slot] : latest?.contributions?.[slot]?.content
    const latestRow = slot === 'summary' ? latest?.summaryRow : latest?.contributions?.[slot]?.row
    if (
      active.current === source &&
      latest?.owner.instance === reading.owner.instance &&
      !latest.failed &&
      ((!latestDoc && !latestRow) ||
        ((result.status === 'success' || result.status === 'partial') &&
          latest.bindings.some((item) => item.slot === slot && item.kind === 'command' && item.form === form.id)))
    ) {
      try {
        windowApi?.notify({ level: result.status === 'success' ? 'success' : 'error', title: result.message })
      } catch {
        // A completed write can outlive the window API.
      }
    }
    return result
  }
  const select = (ref: string) => {
    void open({ ...reading.owner, revision: reading.revision, slot, ref }).catch(() => views.retry(source, reading))
  }
  if (row) {
    return (
      <SurfaceRow
        key={JSON.stringify([reading.owner.instance, slot, formKey(reading, slot)])}
        views={views}
        reading={reading}
        slot={slot}
        row={row}
        current={current}
        submit={submit}
        select={select}
      />
    )
  }
  const allowWorker = placement ? isWorkerAllowedInPlacement(placement) : true
  const workerCode = allowWorker
    ? isLegacySlot
      ? resolveSlotWorker(views.workers, slot, viewId)?.source
      : resolveWorkerView(views.workers, viewId ?? slot)?.source
    : undefined
  const body = (
    <SurfaceDocument
      key={JSON.stringify([reading.owner.instance, slot, formKey(reading, slot)])}
      views={views}
      source={source}
      reading={reading}
      slot={slot}
      code={workerCode}
      current={current}
      submit={submit}
      select={select}
    />
  )
  if (slot === 'summary' && reading.summaryInline) return <div className="min-w-0 px-2 py-1">{body}</div>
  return renderSection ? renderSection(body, count) : body
}
