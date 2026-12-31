import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useRef,
  useSyncExternalStore,
  type ReactNode
} from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import type { WorkerSlot } from '@cherrystudio/agent-plugin-format/workerSlots'
import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import { Badge, Button } from '@cherrystudio/ui'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import { ipcApi } from '@renderer/ipc'
import type { SurfaceViews, SurfaceGesture, SurfaceReading } from '@renderer/services/SurfaceViews'
import { SurfaceWorker, type SurfaceFrame } from '@renderer/services/SurfaceWorker'
import { formatWorkspaceEnvironmentName } from '@renderer/utils/agentPluginSlots'
import { getPluginI18nNamespace } from '@renderer/utils/pluginUi'
import type { PublishedDeclaration } from '@shared/utils/pluginSurfaces'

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
function useReading({ views, scope }: Props) {
  const source = useSurfaceScope(scope, views.pluginId)
  const subscribe = useCallback((notify: () => void) => views.subscribe(source, notify), [views, source])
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
      if (event.documentsOnly) return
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
          {!isValidating && !error && data?.content ? (
            <GenUiRenderer interactive={false} input={data.content} fallback={text} />
          ) : (
            text
          )}
        </div>
        <Button type="button" variant="outline" size="sm" disabled={isValidating} onClick={() => void mutate()}>
          {t(setup.recheckKey)}
        </Button>
      </div>
    )
  }
}

export function SurfaceBadge(props: Props) {
  const { reading } = useReading(props)
  const badge = reading?.badge
  if (!badge) return null
  if (badge.content)
    return (
      <div
        role="img"
        aria-label={badge.label}
        title={badge.label}
        className="inline-flex h-4 max-w-28 shrink-0 items-center overflow-hidden rounded bg-secondary px-1 text-secondary-foreground tabular-nums">
        <GenUiRenderer
          input={badge.content}
          interactive={false}
          fallback={badge.label}
          className="w-auto [&_svg]:size-3"
        />
      </div>
    )
  return (
    <Badge
      variant={badge.tone === 'neutral' || badge.tone === 'success' ? 'secondary' : badge.tone}
      className={badge.tone === 'success' ? 'bg-success-subtle text-success-subtle-foreground' : undefined}>
      {badge.label}
    </Badge>
  )
}

export function SurfaceContent({
  views,
  scope,
  open,
  slot = 'summary',
  renderSection
}: Props & {
  open: (gesture: SurfaceGesture) => Promise<void>
  slot?: WorkerSlot
  renderSection?: (content: ReactNode, count?: ReactNode) => ReactNode
}) {
  const { reading, current, source } = useReading({ views, scope })
  if (!reading?.[slot]) return null
  const body = (
    <SurfaceDocument
      key={reading.owner.instance + ':' + slot}
      reading={reading}
      slot={slot}
      code={views.workers?.[slot]?.source}
      current={current}
      select={(ref) => {
        void open({ ...reading.owner, revision: reading.revision, ref }).catch(() => views.retry(source, reading))
      }}
    />
  )
  return renderSection ? renderSection(body, reading.summaryCount) : body
}

function SurfaceDocument({
  reading,
  slot,
  code,
  current,
  select
}: {
  reading: SurfaceReading
  slot: WorkerSlot
  code?: string
  current: () => SurfaceReading | undefined
  select: (ref: string) => void
}) {
  const [frame, setFrame] = useState<SurfaceFrame>()
  const channel = useRef<SurfaceWorker | undefined>(undefined)
  const props = reading.viewProps?.[slot]
  const fallback = reading[slot]!
  useLayoutEffect(() => {
    if (!code || !props) {
      channel.current?.dispose()
      channel.current = undefined
      return
    }
    channel.current ??= new SurfaceWorker(setFrame)
    channel.current.update(code, { revision: reading.revision, refs: reading.refs, props, fallback })
  }, [code, reading, props, fallback])
  useLayoutEffect(
    () => () => {
      channel.current?.dispose()
      channel.current = undefined
    },
    [code]
  )

  const view = code && props && frame?.revision === reading.revision ? frame : undefined
  const displayed = useRef<SurfaceReading | SurfaceFrame | undefined>(undefined)
  const visible = view ?? reading
  useLayoutEffect(() => {
    displayed.current = visible
    return () => {
      displayed.current = undefined
    }
  }, [visible])
  const active = () => current() === reading && displayed.current === visible && (!view || view.current())
  const actions = new Map<string, () => void>()
  for (const ref of reading.refs)
    actions.set(ref, () => {
      if (active()) select(ref)
    })
  for (const [ref, eventId] of view?.local ?? [])
    actions.set(ref, () => {
      if (active()) view?.click(eventId)
    })
  return <GenUiRenderer input={view?.input ?? fallback} interactive={!reading.failed} actions={actions} />
}
