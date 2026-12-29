import { Check } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import type {
  AgentWorkspaceSourceDraft,
  AgentWorkspaceSourcePrepareContext,
  AgentWorkspaceSourceProps
} from '@cherrystudio/plugin-sdk/ui/agent'
import { Badge, Button, Input, ScrollArea } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type { InputFor, OutputFor } from '@shared/ipc/types'
import type { PublishedDeclaration, WorkspaceLabels } from '@shared/utils/pluginSurfaces'

import { useSurfaceSetup } from './PluginSurface'

type Owner = InputFor<'plugin.workspace.cancel'>
type List = OutputFor<'plugin.workspace.list'>
type Props = AgentWorkspaceSourceProps &
  Omit<Owner, 'operationId'> & { labels: WorkspaceLabels; setup?: PublishedDeclaration['setup'] }

function draftFor(pluginId: string, generation: number, item?: List['items'][number]): AgentWorkspaceSourceDraft {
  async function resolve(
    phase: 'prepare' | 'preflight',
    signal: AbortSignal,
    context?: AgentWorkspaceSourcePrepareContext
  ) {
    signal.throwIfAborted()
    if (!item) throw new Error('No workspace selected')
    const operationId = context?.operationId ?? crypto.randomUUID()
    const op = { pluginId, generation, operationId }
    const cancel = () => {
      void ipcApi.request('plugin.workspace.cancel', op).catch(() => {})
    }
    const off =
      context &&
      ipcApi.on('plugin.workspace.progress', (event) => {
        if (
          !signal.aborted &&
          event.pluginId === pluginId &&
          event.generation === generation &&
          event.operationId === operationId
        )
          context.reportProgress(event.progress)
      })
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const result = await ipcApi.request('plugin.workspace.resolve', { ...op, token: item.token, phase })
      signal.throwIfAborted()
      return result
    } finally {
      off?.()
      signal.removeEventListener('abort', cancel)
    }
  }
  const suggestedIcon = item?.suggestAvatarAsIcon && item.avatarUrl ? 'url:' + item.avatarUrl : undefined
  return {
    suggestedIcon,
    canSubmit: Boolean(item),
    targetPathPreview: item?.path,
    suggestedName: item?.name,
    executionMode: 'background',
    formState: item?.token,
    preflight: (signal) => resolve('preflight', signal),
    async prepare(signal, context) {
      const result = await resolve('prepare', signal, context)
      if (result.status !== 'ready') throw new Error('Workspace not prepared')
      return { path: result.path, suggestedName: item?.name, suggestedIcon }
    }
  }
}

export function WorkspaceSource({ pluginId, generation, labels, setup, disabled, onDraftChange, initialState }: Props) {
  const { t } = useTranslation(getPluginI18nNamespace(pluginId))
  const { t: local } = useTranslation()
  const [query, setQuery] = useState('')
  const [list, setList] = useState<List>({ items: [] })
  const [choice, select] = useState(typeof initialState === 'string' ? initialState : undefined)
  const [page, setPage] = useState<{ cursor?: string }>({})
  const [state, setState] = useState<'loading' | 'failed' | 'ready'>('loading')
  const { ready, content } = useSurfaceSetup(pluginId, generation, setup)
  const selected = ready ? list.items.find((row) => row.token === choice) : undefined
  useEffect(
    () => onDraftChange(draftFor(pluginId, generation, selected)),
    [pluginId, generation, selected, onDraftChange]
  )
  useEffect(
    () =>
      ipcApi.on('plugin.surface.reset', (event) => {
        if (event.documentsOnly) return
        if (event.pluginId !== pluginId || event.generation !== generation) return
        setList({ items: [] })
        select(undefined)
        setPage({})
      }),
    [pluginId, generation]
  )
  useEffect(() => {
    if (!ready) return
    let retired = false
    setState('loading')
    void ipcApi.request('plugin.workspace.list', { pluginId, generation, cursor: page.cursor }).then(
      (result) => {
        if (retired) return
        setList((prev) => {
          if (!page.cursor) return result
          const items = new Map(prev.items.map((row) => [row.token, row]))
          for (const row of result.items) items.set(row.token, row)
          return { ...result, items: [...items.values()] }
        })
        setState('ready')
      },
      () => {
        if (!retired) setState('failed')
      }
    )
    return () => {
      retired = true
    }
  }, [pluginId, generation, page, ready])
  if (!ready) return content
  const filter = query.trim().toLowerCase()
  const visible = list.items.filter((row) =>
    [row.label, row.description].some((text) => text?.toLowerCase().includes(filter))
  )
  return (
    <div className="flex min-h-0 flex-col gap-2">
      <Input
        disabled={disabled}
        placeholder={t(labels.search)}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <ScrollArea className="h-60" contentProps={{ className: 'flex flex-col gap-1' }}>
        {visible.map((row) => (
          <Button
            key={row.token}
            className="h-auto w-full flex-col items-start gap-1 py-2 text-left"
            variant={row === selected ? 'secondary' : 'ghost'}
            disabled={disabled}
            aria-pressed={row === selected}
            onClick={() => select(row.token)}>
            <span className="flex w-full min-w-0 items-center gap-1.5">
              {row === selected ? (
                <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              ) : (
                row.avatarUrl && (
                  <img
                    key={row.avatarUrl}
                    src={row.avatarUrl}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="size-3.5 shrink-0 rounded-xs object-cover"
                    onError={(event) => {
                      event.currentTarget.hidden = true
                    }}
                  />
                )
              )}
              <span className="truncate text-xs font-medium">{row.label}</span>
              {row.badgeKey && (
                <Badge variant="outline" className="ml-auto h-4 px-1.5 text-[10px]">
                  {t(row.badgeKey)}
                </Badge>
              )}
            </span>
            {row.description && (
              <span className="w-full truncate text-xs font-normal text-muted-foreground">{row.description}</span>
            )}
          </Button>
        ))}
        {!visible.length && state === 'ready' && <p className="p-3 text-sm text-muted-foreground">{t(labels.empty)}</p>}
        {state === 'loading' && (
          <p role="status" className="p-3 text-sm text-muted-foreground">
            {local('common.loading')}
          </p>
        )}
        {state === 'failed' && (
          <Button variant="outline" disabled={disabled} onClick={() => setPage({ ...page })}>
            {local('common.retry')}
          </Button>
        )}
        {state === 'ready' && list.next && (
          <Button variant="ghost" disabled={disabled} onClick={() => setPage({ cursor: list.next })}>
            {t(labels.more)}
          </Button>
        )}
      </ScrollArea>
    </div>
  )
}
