import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { connected, useDesktopStatus } from '@renderer/hooks/useRemoteDesktops'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { DesktopProfile } from '@shared/ipc/schemas/remoteDesktop'

import { RemoteConversation } from './RemoteConversation'
import { pages } from './remotePages'
import { useRemoteCommand } from './useRemoteCommand'

const selectStyle = 'rounded-md border border-input bg-background px-2 py-1.5 text-sm'
function CreateSession({
  host,
  agentId,
  created
}: {
  host: DesktopProfile
  agentId: string
  created: (id: string) => void
}) {
  const { t } = useTranslation()
  const { connectionId } = host
  const creation = useRemoteCommand()
  const [workspace, setWorkspace] = useState('')
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState(false)
  const { data, error } = useSWR(['desktop-options', connectionId, agentId, host.models], async () => {
    let system = false
    const workspaces = await pages(async (cursor) => {
      const result = await ipcApi.request('remote_desktop.workspaces_list', {
        connectionId,
        params: { agentId, cursor }
      })
      system ||= !!result.systemWorkspace
      return result
    })
    const models = host.models
      ? await pages((cursor) =>
          ipcApi.request('remote_desktop.models_list', { connectionId, params: { agentId, cursor } })
        )
      : []
    return { workspaces, models, system }
  })
  if (!data) return <span>{t(error ? 'common.error' : 'common.loading')}</span>
  const selected = workspace || data.workspaces[0]?.workspaceId
  async function create() {
    setBusy(true)
    try {
      const choice = model ? data?.models[Number(model)] : undefined
      const result = await creation.run(agentId, (commandId) =>
        ipcApi.request('remote_desktop.session_create', {
          connectionId,
          params: {
            agentId,
            commandId,
            workspace: !selected || selected === 'system' ? { kind: 'system' } : { kind: 'registered', id: selected },
            model: choice ? { modelId: choice.modelId, providerId: choice.providerId } : undefined
          }
        })
      )
      if (result.sessionId && result.status === 'applied') created(result.sessionId)
      else toast.error(t('agent.session.create.error.failed'))
    } catch {
      toast.error(t('agent.session.create.error.failed'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-muted p-2">
      <select
        className={selectStyle}
        aria-label={t('agent.diff.scope_group.workspace')}
        value={selected}
        disabled={busy || !connected(host)}
        onChange={(e) => {
          creation.reset()
          setWorkspace(e.target.value)
        }}>
        {data.workspaces.map((item) => (
          <option key={item.workspaceId} value={item.workspaceId}>
            {item.name}
          </option>
        ))}
        {data.system && <option value="system">{t('common.default')}</option>}
      </select>
      {host.models && (
        <select
          className={selectStyle}
          aria-label={t('common.model')}
          value={model}
          disabled={busy || !connected(host)}
          onChange={(e) => {
            creation.reset()
            setModel(e.target.value)
          }}>
          <option value="">
            {t('common.model')} · {t('common.default')}
          </option>
          {data.models.map((item, i) => (
            <option key={item.providerId + item.modelId} value={i}>
              {item.name} · {item.providerName}
            </option>
          ))}
        </select>
      )}
      <Button disabled={busy || !connected(host) || (!selected && !data.system)} onClick={() => void create()}>
        {t('common.confirm')}
      </Button>
    </div>
  )
}

export function RemoteAgents({ host, switcher }: { host: DesktopProfile; switcher: ReactNode }) {
  const { t } = useTranslation()
  const { connectionId } = host
  const status = useDesktopStatus(host)
  const online = connected(host)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [creatingAgentId, setCreatingAgentId] = useState('')
  const [current, select] = useState('')
  const { data: agents, error } = useSWR(online ? ['desktop-agents', connectionId] : null, () =>
    pages((cursor) => ipcApi.request('remote_desktop.agents_list', { connectionId, params: { cursor } }))
  )
  const {
    data: sessions,
    mutate,
    error: sessionError
  } = useSWR(
    online ? ['desktop-sessions', connectionId, filter] : null,
    () =>
      pages((cursor) =>
        ipcApi.request('remote_desktop.sessions_list', {
          connectionId,
          params: { cursor, agentId: filter || undefined }
        })
      ),
    { refreshInterval: 15000 }
  )
  const agentId = creatingAgentId || filter || agents?.[0]?.agentId || ''
  const selectedAgent = agents?.find(
    (agent) =>
      agent.agentId ===
      (creatingAgentId ? agentId : (sessions?.find((item) => item.sessionId === current)?.agentId ?? filter))
  )
  const digest = selectedAgent?.avatar?.lightDigest
  const { data: avatar } = useSWR(
    online && digest ? ['desktop-avatar', connectionId, digest] : null,
    () => ipcApi.request('remote_desktop.avatar_read', { connectionId, params: { digest: digest! } }),
    { shouldRetryOnError: false }
  )
  return (
    <div className="flex h-full min-h-0 w-full bg-background text-sm">
      <aside className="flex w-64 shrink-0 flex-col gap-2 border-r border-border p-2">
        {switcher}
        <input
          className={selectStyle}
          aria-label={t('common.search')}
          placeholder={t('common.search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          className={selectStyle}
          aria-label={t('common.agent')}
          value={creatingAgentId ? agentId : filter}
          onChange={(e) => {
            if (creatingAgentId) setCreatingAgentId(e.target.value)
            setFilter(e.target.value)
            select('')
          }}>
          {!creatingAgentId && <option value="">{t('common.all')}</option>}
          {agents?.map((item) => (
            <option key={item.agentId} value={item.agentId}>
              {item.emoji} {item.name}
            </option>
          ))}
        </select>
        <Button
          variant="outline"
          disabled={!online || !agentId}
          onClick={() => setCreatingAgentId(creatingAgentId ? '' : agentId)}>
          {t(creatingAgentId ? 'common.cancel' : 'agent.tasks.runMode.new.label')}
        </Button>
        {creatingAgentId && (
          <CreateSession
            key={agentId}
            host={host}
            agentId={agentId}
            created={(id) => {
              select(id)
              setCreatingAgentId('')
              void mutate()
            }}
          />
        )}
        <ScrollArea className="min-h-0">
          {(error || sessionError) && <p role="alert">{t('common.error')}</p>}
          {sessions
            ?.filter((s) => s.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
            .map((s) => (
              <button
                type="button"
                key={s.sessionId}
                aria-pressed={current === s.sessionId}
                className="block w-full truncate rounded-md p-2 text-start hover:bg-muted aria-pressed:bg-accent"
                onClick={() => select(s.sessionId)}>
                {s.title || t('common.unnamed')}
                <span className="block truncate text-xs text-muted-foreground">
                  {agents?.find((item) => item.agentId === s.agentId)?.name}
                </span>
              </button>
            ))}
        </ScrollArea>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-3 border-b border-border px-4 py-2">
          <strong>{host.name}</strong>
          <span role="status" className="rounded-md bg-muted px-2 py-1 text-xs">
            {status}
          </span>
          {selectedAgent && (
            <div className="flex min-w-0 items-center gap-2">
              {avatar ? (
                <img
                  alt=""
                  className="size-5 rounded-md"
                  src={'data:' + avatar.mediaType + ';base64,' + avatar.dataBase64}
                />
              ) : (
                selectedAgent.emoji
              )}
              <span className="truncate">{selectedAgent.name}</span>
            </div>
          )}
          {!online && (
            <Button
              size="sm"
              disabled={host.status === 'connecting'}
              onClick={() => void ipcApi.request('remote_desktop.connect', { connectionId })}>
              {t('deviceConnections.relay.connect')}
            </Button>
          )}
        </header>
        {current && (online || host.status === 'connecting' || host.status === 'offline') ? (
          <RemoteConversation host={host} sessionId={current} />
        ) : (
          <div className="m-auto text-muted-foreground">
            {t('agent.sidebar_title')} · {host.name}
          </div>
        )}
      </main>
    </div>
  )
}
