import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import type { WorkerSlot } from '@cherrystudio/agent-plugin-format/workerSlots'
import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import { Badge, Button } from '@cherrystudio/ui'
import { useWindow } from '@renderer/hooks/plugins/pluginScope'
import { ipcApi } from '@renderer/ipc'
import { formKey, type SurfaceViews, type SurfaceGesture } from '@renderer/services/SurfaceViews'
import { formatWorkspaceEnvironmentName } from '@renderer/utils/agentPluginSlots'
import { getPluginI18nNamespace } from '@renderer/utils/pluginUi'
import { cn } from '@renderer/utils/style'
import { badgeSummaryActionRef, type PublishedDeclaration } from '@shared/utils/pluginSurfaces'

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
function useSurfaceSubscription({ views, scope }: Props, slot: WorkerSlot | 'badge') {
  const source = useSurfaceScope(scope, views.pluginId)
  const subscribe = useCallback((notify: () => void) => views.subscribe(source, slot, notify), [views, source, slot])
  return { source, subscribe }
}

function useReading(props: Props, slot: WorkerSlot) {
  const { views } = props
  const { source, subscribe } = useSurfaceSubscription(props, slot)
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
  ...props
}: Props & { onActivate?: (gesture: SurfaceGesture) => Promise<void> }) {
  const { views } = props
  const { source, subscribe } = useSurfaceSubscription(props, 'badge')
  const snapshot = useSyncExternalStore(subscribe, () => views.currentBadge(source))
  const badge = snapshot?.badge
  if (!badge) return null
  const reading = 'owner' in snapshot ? snapshot : undefined
  const ref = reading?.badge?.actionRef ?? (reading?.badge?.opensSummary ? badgeSummaryActionRef : undefined)
  const activate =
    reading && !reading.failed && ref && onActivate
      ? () => {
          void onActivate({ ...reading.owner, revision: reading.revision, slot: 'badge', ref }).catch(() =>
            views.retry(source, reading)
          )
        }
      : undefined
  const isSecondarySurface = Boolean(badge.content) || badge.tone === 'neutral'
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
          cn(
            'group/badge cursor-pointer transition-colors focus-visible:ring-2 focus-visible:ring-ring',
            isSecondarySurface
              ? 'hover:bg-secondary-hover hover:text-foreground focus-visible:bg-secondary-hover focus-visible:text-foreground active:bg-secondary-active'
              : 'hover:opacity-85 focus-visible:opacity-85 active:opacity-75'
          )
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
            if (views.current(source) === reading) activate()
          }}>
          {content}
        </button>
      ) : (
        <span role="img">{content}</span>
      )}
    </Badge>
  )
}

export function SurfaceContent({
  views,
  scope,
  open,
  slot = 'summary',
  renderSection,
  fallback
}: Props & {
  open: (gesture: SurfaceGesture) => Promise<void>
  slot?: WorkerSlot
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
  if (!reading?.[slot]) return fallback ?? null
  const body = (
    <SurfaceDocument
      key={JSON.stringify([reading.owner.instance, slot, formKey(reading, slot)])}
      views={views}
      source={source}
      reading={reading}
      slot={slot}
      code={views.workers?.[slot]?.source}
      current={current}
      submit={async (ref, form) => {
        const input = { ...reading.owner, revision: reading.revision, slot, ref, form }
        const response = await views.invoke(source, input).catch(() => undefined)
        const result =
          response?.kind === 'command' && response.result.status !== 'unknown'
            ? response.result
            : { status: 'unknown' as const, message: t('plugins.surface.unknown') }
        const latest = current()
        if (
          active.current === source &&
          latest?.owner.instance === reading.owner.instance &&
          !latest.failed &&
          (!latest[slot] ||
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
      }}
      select={(ref) => {
        void open({ ...reading.owner, revision: reading.revision, slot, ref }).catch(() => views.retry(source, reading))
      }}
    />
  )
  if (slot === 'summary' && reading.summaryInline) return <div className="min-w-0 px-2 py-1">{body}</div>
  return renderSection ? renderSection(body, reading.summaryCount) : body
}
