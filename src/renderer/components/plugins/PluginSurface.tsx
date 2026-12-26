import { useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import type { AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'
import { Badge } from '@cherrystudio/ui'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import type { SurfaceViews, SurfaceGesture } from '@renderer/services/plugins/surfaceViews'

interface Props {
  views: SurfaceViews
  scope: AgentSessionScope
}
function useReading({ views, scope }: Props) {
  const { i18n } = useTranslation()
  const locale = i18n.language || 'en-us'
  const { sessionId, workspaceId, workspacePath, environment } = scope
  const environmentId = environment?.id ?? null
  const source = useMemo(
    () => ({ sessionId, workspaceId, workspacePath, environmentId, locale }),
    [sessionId, workspaceId, workspacePath, environmentId, locale]
  )
  const subscribe = useCallback((notify: () => void) => views.subscribe(source, notify), [views, source])
  const current = () => views.current(source)
  const reading = useSyncExternalStore(subscribe, current)
  return { reading, current }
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

export function SurfaceSummary({
  views,
  scope,
  open,
  renderSection
}: Props & {
  open: (gesture: SurfaceGesture) => Promise<void>
  renderSection?: (content: ReactNode) => ReactNode
}) {
  const { reading, current } = useReading({ views, scope })
  if (!reading?.summary) return null
  const actions = new Map(
    reading.refs.map((ref) => [
      ref,
      () => {
        if (current() === reading) void open({ ...reading.owner, revision: reading.revision, ref }).catch(views.refresh)
      }
    ])
  )
  const body = <GenUiRenderer key={reading.owner.instance} input={reading.summary} interactive actions={actions} />
  return renderSection ? renderSection(body) : body
}
