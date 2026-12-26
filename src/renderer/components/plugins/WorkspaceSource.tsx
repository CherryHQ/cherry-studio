import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import type {
  AgentWorkspaceSourceDraft,
  AgentWorkspaceSourcePrepareContext,
  AgentWorkspaceSourceProps
} from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, Input, ScrollArea } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type { InputFor, OutputFor } from '@shared/ipc/types'
import type { WorkspaceLabels } from '@shared/utils/pluginSurfaces'

type Owner = InputFor<'plugin.workspace.cancel'>
type List = OutputFor<'plugin.workspace.list'>
type Props = AgentWorkspaceSourceProps & Omit<Owner, 'operationId'> & { labels: WorkspaceLabels }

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
  return {
    canSubmit: Boolean(item),
    targetPathPreview: item?.path,
    suggestedName: item?.name,
    executionMode: 'background',
    formState: item?.label,
    preflight: (signal) => resolve('preflight', signal),
    async prepare(signal, context) {
      const result = await resolve('prepare', signal, context)
      if (result.status !== 'ready') throw new Error('Workspace not prepared')
      return { path: result.path, suggestedName: item?.name }
    }
  }
}

export function WorkspaceSource({ pluginId, generation, labels, disabled, onDraftChange, initialState }: Props) {
  const { t } = useTranslation(getPluginI18nNamespace(pluginId))
  const { t: local } = useTranslation()
  const restore = useRef(initialState)
  const [query, setQuery] = useState('')
  const [list, setList] = useState<List>({ items: [] })
  const [choice, select] = useState<string | undefined>()
  const [page, setPage] = useState<{ cursor?: string }>({})
  const [state, setState] = useState<'loading' | 'failed' | 'ready'>('loading')
  const selected = list.items.find((row) => row.token === choice)
  useEffect(
    () => onDraftChange(draftFor(pluginId, generation, selected)),
    [pluginId, generation, selected, onDraftChange]
  )
  useEffect(
    () =>
      ipcApi.on('plugin.surface.reset', (event) => {
        if (event.pluginId !== pluginId || event.generation !== generation) return
        setList({ items: [] })
        restore.current = undefined
        select(undefined)
        setPage({})
      }),
    [pluginId, generation]
  )
  useEffect(() => {
    let retired = false
    setState('loading')
    void ipcApi.request('plugin.workspace.list', { pluginId, generation, cursor: page.cursor }).then(
      (result) => {
        if (retired) return
        setList((prev) => (page.cursor ? { ...result, items: [...prev.items, ...result.items] } : result))
        if (!page.cursor && restore.current) {
          select(result.items.find((row) => row.label === restore.current)?.token)
          restore.current = undefined
        }
        setState('ready')
      },
      () => {
        if (!retired) setState('failed')
      }
    )
    return () => {
      retired = true
    }
  }, [pluginId, generation, page])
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
            className="h-auto flex-col items-start gap-0.5 py-2 text-left"
            variant={row === selected ? 'secondary' : 'ghost'}
            disabled={disabled}
            aria-pressed={row === selected}
            onClick={() => select(row.token)}>
            <span className="w-full truncate">{row.label}</span>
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
