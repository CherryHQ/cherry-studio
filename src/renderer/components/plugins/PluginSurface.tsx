import { useCallback, useLayoutEffect, useMemo, useState, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import type { AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'
import { Badge } from '@cherrystudio/ui'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import type { SurfaceViews, SurfaceGesture, SurfaceReading } from '@renderer/services/SurfaceViews'
import { SurfaceWorker, type SurfaceFrame } from '@renderer/services/SurfaceWorker'

interface Props {
  views: SurfaceViews
  scope: AgentSessionScope
}
export function useSurfaceScope(scope: AgentSessionScope) {
  const { i18n } = useTranslation()
  const locale = i18n.language || 'en-us'
  const { sessionId, workspaceId, workspacePath, environment } = scope
  const environmentId = environment?.id ?? null
  return useMemo(
    () => ({ sessionId, workspaceId, workspacePath, environmentId, locale }),
    [sessionId, workspaceId, workspacePath, environmentId, locale]
  )
}
function useReading({ views, scope }: Props) {
  const source = useSurfaceScope(scope)
  const subscribe = useCallback((notify: () => void) => views.subscribe(source, notify), [views, source])
  const current = () => views.current(source)
  const reading = useSyncExternalStore(subscribe, current)
  return { reading, current, source }
}

export function SurfaceBadge(props: Props) {
  const { reading } = useReading(props)
  const badge = reading?.badge
  if (!badge) return null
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
  slot?: 'header' | 'summary'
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
  slot: 'summary' | 'header'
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
