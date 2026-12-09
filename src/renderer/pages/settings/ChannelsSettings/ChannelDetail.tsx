import { ChevronDown, CircleSlash, FileText, Folder, Pencil, Plus, Trash2 } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ChannelConfigDialog } from '@renderer/components/channel/ChannelConfigDialog'
import type { AvailableChannel, ChannelData, ChannelUpdates } from '@renderer/components/channel/channelTypes'
import CopyButton from '@renderer/components/CopyButton'
import { WorkspaceSelector } from '@renderer/components/resourceCatalog/WorkspaceSelector'
import { SettingGroup, SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { useSharedCacheSelector } from '@renderer/data/hooks/useCache'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useChannels } from '@renderer/hooks/agent/useChannels'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { getChannelTypeIcon } from '@renderer/utils/agentSession'
import { normalizePermissionMode } from '@shared/ai/agentPermissionMode'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import type { AgentPermissionMode, AgentType } from '@shared/data/api/schemas/agents'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { ChannelStatus } from '@shared/data/types/channel'

const logger = loggerService.withContext('ChannelDetail')

// --------------- Types ---------------

type LogEntry = { timestamp: number; level: string; message: string; channelId: string }
// --------------- Helpers ---------------

function truncateId(s: string, prefixLen = 7, suffixLen = 3): string {
  if (s.length <= prefixLen + suffixLen + 3) return s
  return `${s.slice(0, prefixLen)}...${s.slice(-suffixLen)}`
}

function getChannelSummary(channel: ChannelData): string {
  const cfg = channel.config
  const chatIds = (cfg.allowed_chat_ids as string[]) ?? []
  const parts: string[] = []

  switch (channel.type) {
    case 'feishu': {
      if (cfg.app_id) parts.push(truncateId(cfg.app_id as string))
      const domain = cfg.domain as string
      parts.push(domain === 'lark' ? 'Lark (International)' : 'Feishu (China)')
      break
    }
    case 'telegram':
      if (cfg.bot_token) parts.push(`Token: ${truncateId(cfg.bot_token as string)}`)
      if (chatIds.length > 0) parts.push(`${chatIds.length} chat IDs`)
      break
    case 'qq':
      if (cfg.app_id) parts.push(truncateId(cfg.app_id as string))
      if (chatIds.length > 0) parts.push(`${chatIds.length} chat IDs`)
      break
    case 'discord': {
      if (cfg.bot_token) parts.push(`Token: ${truncateId(cfg.bot_token as string)}`)
      const channelIds = (cfg.allowed_channel_ids as string[]) ?? []
      if (channelIds.length > 0) parts.push(`${channelIds.length} channel IDs`)
      break
    }
    case 'slack': {
      if (cfg.bot_token) parts.push(`Token: ${truncateId(cfg.bot_token as string)}`)
      const slackChannelIds = (cfg.allowed_channel_ids as string[]) ?? []
      if (slackChannelIds.length > 0) parts.push(`${slackChannelIds.length} channel IDs`)
      break
    }
    case 'dingtalk':
      if (cfg.client_id) parts.push(truncateId(cfg.client_id as string))
      break
    case 'wecom':
      if (cfg.bot_id) parts.push(truncateId(cfg.bot_id as string))
      break
    case 'wechat':
      break
  }
  return parts.join(' \u00b7 ')
}

const MAX_LOG_ENTRIES = 200

function mergeLogs(history: LogEntry[], live: LogEntry[]): LogEntry[] {
  const seen = new Set<string>()
  const merged = [...history, ...live].filter((entry) => {
    const key = `${entry.timestamp}:${entry.level}:${entry.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return merged.slice(-MAX_LOG_ENTRIES)
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString()
}

const LOG_LEVEL_COLORS: Record<string, string> = {
  error: 'var(--error)',
  warn: 'var(--warning)',
  info: 'var(--info)',
  debug: 'var(--foreground-tertiary)'
}

const NO_AGENT_VALUE = '__none'

// --------------- Log Modal ---------------

const ChannelLogModal: FC<{
  open: boolean
  channelId: string | null
  channelName: string
  onClose: () => void
}> = ({ open, channelId, channelName, onClose }) => {
  const { t } = useTranslation()
  const [logs, setLogs] = useState<LogEntry[]>([])
  const logEndRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open || !channelId) {
      setLogs([])
      return
    }

    let disposed = false
    ipcApi
      .request('channel.get_logs', channelId)
      .then((history) => {
        if (!disposed) setLogs((current) => mergeLogs(history, current))
      })
      .catch((err) => {
        logger.warn('Failed to load channel logs', { channelId, err })
      })
    return () => {
      disposed = true
    }
  }, [open, channelId])

  // Subscribe to real-time logs
  useIpcOn('channel.log', (entry) => {
    if (entry.channelId === channelId) {
      setLogs((prev) => [...prev.slice(-(MAX_LOG_ENTRIES - 1)), entry])
    }
  })

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [logs.length])

  const logsText = useMemo(
    () => logs.map((e) => `${formatTime(e.timestamp)} [${e.level.toUpperCase()}] ${e.message}`).join('\n'),
    [logs]
  )

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent className="max-w-150" closeLabel={t('common.close')}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span>{`${channelName} — ${t('agent.channels.logs')}`}</span>
            {logs.length > 0 && <CopyButton textToCopy={logsText} size={14} />}
          </DialogTitle>
        </DialogHeader>
        <div className="max-h-100 overflow-y-auto rounded-md bg-background-subtle p-2 font-mono text-[11px] leading-[1.6]">
          {logs.length === 0 && (
            <div className="py-8 text-center text-xs text-muted-foreground">{t('agent.channels.noLogs')}</div>
          )}
          {logs.map((entry, i) => (
            <div key={i} className="flex gap-2 py-px whitespace-pre-wrap">
              <span className="shrink-0 text-muted-foreground">{formatTime(entry.timestamp)}</span>
              <span style={{ color: LOG_LEVEL_COLORS[entry.level] ?? 'var(--foreground-tertiary)' }}>
                [{entry.level.toUpperCase()}]
              </span>
              <span className="break-all">{entry.message}</span>
            </div>
          ))}
          <div ref={logEndRef} />
        </div>
      </DialogContent>
    </Dialog>
  )
}

// --------------- Edit Modal ---------------

type EditModalProps = {
  open: boolean
  isNew: boolean
  channel: ChannelData | null
  agents: ChannelAgentOption[]
  onClose: () => void
  onSave: (id: string, updates: ChannelUpdates) => void
  onDelete: (id: string) => void
}

/** An Agent a channel can bind to, with what decides which permission overrides the channel may pick. */
type ChannelAgentOption = { id: string; name: string; type: AgentType; permissionMode: AgentPermissionMode }

const ChannelEditModal: FC<EditModalProps> = ({ open, isNew, channel, agents, onClose, onSave, onDelete }) => {
  const { t } = useTranslation()
  const [agentId, setAgentId] = useState<string | null>(null)
  // `null` = "No work directory" (system workspace); a string binds the channel to that user workspace.
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)
  const { data: workspaces, refetch: refetchWorkspaces } = useQuery('/agent-workspaces')
  useDataChange('/agent-workspaces', () => void refetchWorkspaces())

  useEffect(() => {
    if (channel) {
      setAgentId(channel.agentId ?? null)
      setWorkspaceId(channel.workspace?.type === AGENT_WORKSPACE_TYPE.USER ? channel.workspace.workspaceId : null)
    }
  }, [channel])

  const handleAgentChange = useCallback(
    (value: string) => {
      const nextAgentId = value === NO_AGENT_VALUE ? null : value
      setAgentId(nextAgentId)
      if (channel) {
        onSave(channel.id, { agentId: nextAgentId })
      }
    },
    [channel, onSave]
  )

  const handleWorkspaceChange = useCallback(
    (nextWorkspaceId: string | null) => {
      setWorkspaceId(nextWorkspaceId)
      if (channel) {
        onSave(channel.id, {
          workspace:
            nextWorkspaceId === null
              ? { type: AGENT_WORKSPACE_TYPE.SYSTEM }
              : { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: nextWorkspaceId }
        })
      }
    },
    [channel, onSave]
  )

  const boundAgent = agents.find((agent) => agent.id === agentId)
  const isSystemWorkspace = workspaceId === null
  const workspaceLabel = isSystemWorkspace
    ? t('agent.session.workspace_selector.no_project')
    : (workspaces?.find((w) => w.id === workspaceId)?.name ?? workspaceId)

  const handleUpdate = useCallback(
    (updates: ChannelUpdates) => {
      if (channel) onSave(channel.id, updates)
    },
    [channel, onSave]
  )

  return (
    <ChannelConfigDialog
      open={open}
      channel={channel}
      onClose={onClose}
      onNameSubmit={isNew ? onClose : undefined}
      onConfigChange={handleUpdate}
      // Only modes the bound Agent's runtime can run, so Pi never offers Plan.
      agentPermissionMode={boundAgent?.permissionMode}
      permissionModes={boundAgent ? AGENT_RUNTIME_CAPABILITIES[boundAgent.type].permissionModes : undefined}
      onRemove={() => channel && onDelete(channel.id)}
      footer={
        isNew ? (
          <DialogFooter className="shrink-0">
            <Button type="button" variant="emphasis" onClick={onClose}>
              {t('library.config.dialogs.create.channels.done')}
            </Button>
          </DialogFooter>
        ) : undefined
      }>
      <div>
        <Label className="mb-1 block text-xs">{t('agent.channels.bindAgent')}</Label>
        <Select value={agentId ?? NO_AGENT_VALUE} onValueChange={handleAgentChange}>
          <SelectTrigger size="sm" className="w-full">
            <SelectValue placeholder={t('agent.channels.selectAgent')} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_AGENT_VALUE}>{t('common.none')}</SelectItem>
            {agents.map((agent) => (
              <SelectItem key={agent.id} value={agent.id}>
                {agent.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {/* Workspace is a secondary detail — channel sessions default to "No work directory". */}
        <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
          <span>{t('agent.session.display.workdir')}</span>
          <WorkspaceSelector
            value={workspaceId}
            onChange={handleWorkspaceChange}
            align="start"
            trigger={
              <Button variant="ghost" size="sm" className="h-6 gap-1 px-1.5 text-muted-foreground">
                {isSystemWorkspace ? <CircleSlash className="size-3.5" /> : <Folder className="size-3.5" />}
                <span className="max-w-40 truncate">{workspaceLabel}</span>
                <ChevronDown className="size-3.5" />
              </Button>
            }
          />
        </div>
      </div>
    </ChannelConfigDialog>
  )
}

// --------------- Instance Row ---------------

const ChannelInstanceRow: FC<{
  channel: ChannelData
  agents: ChannelAgentOption[]
  connectionStatus: ChannelStatus | undefined
  onEdit: () => void
  onDelete: () => void
  onToggle: (active: boolean) => void
  onShowLogs: () => void
}> = ({ channel, agents, connectionStatus, onEdit, onDelete, onToggle, onShowLogs }) => {
  const { t } = useTranslation()
  const summary = getChannelSummary(channel)
  const agentName = agents.find((a) => a.id === channel.agentId)?.name
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)

  const isConnected = connectionStatus?.connected ?? false
  const hasError = connectionStatus?.error

  let statusColor = 'bg-muted-foreground' // inactive or unknown
  let statusTag: React.ReactNode = null
  if (channel.isActive) {
    if (isConnected) {
      statusColor = 'bg-success'
      statusTag = (
        <Badge className="border-success-border bg-success-subtle px-1.5 py-0 text-[10px] leading-3.5 text-success-subtle-foreground">
          {t('agent.channels.connected')}
        </Badge>
      )
    } else if (hasError) {
      statusColor = 'bg-error'
      statusTag = (
        <Tooltip title={hasError}>
          <Badge className="border-error-border bg-error-subtle px-1.5 py-0 text-[10px] leading-3.5 text-error-subtle-foreground">
            {t('agent.channels.error')}
          </Badge>
        </Tooltip>
      )
    }
  }

  return (
    <div className="flex items-center gap-3 border-b-[0.5px] border-border px-1 py-2.5 last:border-b-0">
      <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${statusColor}`} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm">
          {channel.name}
          {statusTag}
        </div>
        <div className="text-foreground-400 truncate text-xs">
          {agentName && <span className="mr-2 text-info">{agentName}</span>}
          {summary}
        </div>
      </div>
      <Tooltip title={t('agent.channels.logs')}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('agent.channels.logs')}
          onClick={onShowLogs}
          className="text-muted-foreground">
          <FileText className="size-4" />
        </Button>
      </Tooltip>
      <Tooltip title={t('common.edit')}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('common.edit')}
          onClick={onEdit}
          className="text-muted-foreground">
          <Pencil className="size-4" />
        </Button>
      </Tooltip>
      <Tooltip title={t('common.delete')}>
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground hover:text-destructive! focus-visible:text-destructive!"
          aria-label={t('common.delete')}
          onClick={() => setDeleteConfirmOpen(true)}>
          <Trash2 className="size-4" />
        </Button>
      </Tooltip>
      <ConfirmDialog
        open={deleteConfirmOpen}
        onOpenChange={setDeleteConfirmOpen}
        title={t('agent.channels.deleteConfirm', { name: channel.name })}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive
        onConfirm={onDelete}
      />
      <Switch checked={channel.isActive} onCheckedChange={onToggle} />
    </div>
  )
}

// --------------- Main Detail ---------------

type ChannelDetailProps = {
  channelDef: AvailableChannel
}

const ChannelDetail: FC<ChannelDetailProps> = ({ channelDef }) => {
  const { t } = useTranslation()

  // SWR-managed remote data
  const { channels, isLoading, mutate, createChannel, updateChannel, deleteChannel } = useChannels({
    type: channelDef.type
  })
  const { agents: agentList } = useAgents()
  const agents = useMemo<ChannelAgentOption[]>(
    () =>
      (agentList ?? []).map((a) => ({
        id: a.id,
        name: a.name ?? a.id,
        type: a.type,
        permissionMode: normalizePermissionMode(a.configuration?.permission_mode)
      })),
    [agentList]
  )

  const channelList: ChannelData[] = useMemo(
    () =>
      (channels ?? []).map((ch) => ({
        id: ch.id,
        type: ch.type,
        name: ch.name,
        agentId: ch.agentId,
        workspace: ch.workspace,
        config: ch.config,
        isActive: ch.isActive,
        permissionMode: ch.permissionMode,
        createdAt: ch.createdAt ? new Date(ch.createdAt).getTime() : null,
        updatedAt: ch.updatedAt ? new Date(ch.updatedAt).getTime() : null
      })),
    [channels]
  )

  const [editingChannelId, setEditingChannelId] = useState<string | null>(null)
  const [isEditModalOpen, setIsEditModalOpen] = useState(false)
  const [isNewChannelModal, setIsNewChannelModal] = useState(false)
  const [creating, setCreating] = useState(false)
  const editingChannel = channelList.find((ch) => ch.id === editingChannelId) ?? null

  const openEditModal = useCallback((channelId: string, isNew = false) => {
    setEditingChannelId(channelId)
    setIsNewChannelModal(isNew)
    setIsEditModalOpen(true)
  }, [])
  const closeEditModal = useCallback(() => {
    setIsEditModalOpen(false)
  }, [])

  const channelIds = useMemo(() => channelList.map((channel) => channel.id), [channelList])
  const statusKeys = channelIds.map((id) => `channel.status.${id}` as const)
  const statuses = useSharedCacheSelector(statusKeys, (values) =>
    Object.fromEntries(
      channelIds.flatMap((id, index): Array<[string, ChannelStatus]> => {
        const status = values[index]
        return status ? [[id, status]] : []
      })
    )
  )
  const previousStatuses = useRef<Record<string, ChannelStatus>>({})

  // Log modal
  const [logChannel, setLogChannel] = useState<{ id: string; name: string } | null>(null)

  useEffect(() => {
    for (const status of Object.values(statuses)) {
      if (status.connected && !previousStatuses.current[status.channelId]?.connected) void mutate()
    }
    previousStatuses.current = statuses
  }, [mutate, statuses])

  useIpcOn('channel.feishu.qr_login', (data) => {
    if (channelDef.type === 'feishu' && data.status === 'confirmed') {
      void mutate()
    }
  })

  const handleAdd = useCallback(async () => {
    if (creating) return
    setCreating(true)
    try {
      const existingCount = channels?.length ?? 0
      const newChannel = await createChannel({
        type: channelDef.type,
        name: existingCount > 0 ? `${channelDef.name} ${existingCount + 1}` : channelDef.name,
        workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM },
        config: channelDef.defaultConfig,
        // Feishu and WeChat register by QR, so binding an active channel to an agent
        // starts the adapter flow. Credential-gated channels start inactive.
        isActive: channelDef.type === 'feishu' || channelDef.type === 'wechat'
      } as never)
      if (newChannel) {
        openEditModal(newChannel.id, true)
      }
    } finally {
      setCreating(false)
    }
  }, [channels?.length, channelDef, createChannel, creating, openEditModal])

  const handleSave = useCallback(
    async (channelId: string, updates: ChannelUpdates) => {
      if (!channelList.some((ch) => ch.id === channelId)) return

      const apiUpdates: Record<string, unknown> = {}
      if (updates.name !== undefined) apiUpdates.name = updates.name
      if (updates.agentId !== undefined) apiUpdates.agentId = updates.agentId
      if (updates.workspace !== undefined) apiUpdates.workspace = updates.workspace
      if (updates.configPatch !== undefined) apiUpdates.configPatch = updates.configPatch
      if (updates.config !== undefined) apiUpdates.config = updates.config
      if (updates.isActive !== undefined) apiUpdates.isActive = updates.isActive
      if (updates.permissionMode !== undefined) apiUpdates.permissionMode = updates.permissionMode

      await updateChannel(channelId, apiUpdates)
    },
    [channelList, updateChannel]
  )

  const handleDelete = useCallback(
    async (channelId: string) => {
      if (editingChannelId === channelId) {
        closeEditModal()
      }
      await deleteChannel(channelId)
    },
    [closeEditModal, deleteChannel, editingChannelId]
  )

  const handleToggle = useCallback(
    async (channelId: string, active: boolean) => {
      await handleSave(channelId, { isActive: active })
    },
    [handleSave]
  )

  if (isLoading) {
    return (
      <SettingsContentColumn innerClassName="flex min-h-[40vh] items-center justify-center">
        <Spinner text={t('common.loading')} />
      </SettingsContentColumn>
    )
  }

  const icon = getChannelTypeIcon(channelDef.type)

  return (
    <>
      <SettingsContentColumn>
        <SettingsPageHeader
          title={
            <>
              {icon && <img src={icon} className="size-6 rounded-md object-contain" alt="" />}
              <span className="truncate">{channelDef.name}</span>
            </>
          }
          description={channelDef.available ? t(channelDef.description) : t('agent.channels.comingSoon')}
          action={
            <Button
              type="button"
              size="sm"
              disabled={!channelDef.available || creating}
              variant="outline"
              onClick={handleAdd}>
              <Plus className="size-4" />
              {t('agent.channels.add')}
            </Button>
          }
        />
        <SettingGroup>
          <div className="flex flex-col">
            {channelList.length === 0 && (
              <EmptyState
                compact
                description={t('agent.channels.noInstances', { type: channelDef.name })}
                className="py-8"
              />
            )}
            {channelList.map((ch) => (
              <ChannelInstanceRow
                key={ch.id}
                channel={ch}
                agents={agents}
                connectionStatus={statuses[ch.id]}
                onEdit={() => openEditModal(ch.id)}
                onDelete={() => handleDelete(ch.id)}
                onToggle={(active) => handleToggle(ch.id, active)}
                onShowLogs={() => setLogChannel({ id: ch.id, name: ch.name })}
              />
            ))}
          </div>
        </SettingGroup>
      </SettingsContentColumn>

      <ChannelEditModal
        open={isEditModalOpen}
        isNew={isNewChannelModal}
        channel={editingChannel}
        agents={agents}
        onClose={closeEditModal}
        onSave={handleSave}
        onDelete={handleDelete}
      />

      <ChannelLogModal
        open={!!logChannel}
        channelId={logChannel?.id ?? null}
        channelName={logChannel?.name ?? ''}
        onClose={() => setLogChannel(null)}
      />
    </>
  )
}

export default ChannelDetail
