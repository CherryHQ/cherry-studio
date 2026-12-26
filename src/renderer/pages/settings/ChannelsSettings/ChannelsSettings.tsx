import { ChevronDown, CircleSlash, Ellipsis, FileText, Pencil, Plus, Trash2 } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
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
import {
  type AvailableChannel,
  CHANNEL_MENU_PLATFORMS,
  type ChannelData,
  type ChannelUpdates
} from '@renderer/components/channel/channelTypes'
import CopyButton from '@renderer/components/CopyButton'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import { WorkspaceSelector } from '@renderer/components/resourceCatalog/WorkspaceSelector'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { useSharedCacheSelector } from '@renderer/data/hooks/useCache'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useChannels } from '@renderer/hooks/agent/useChannels'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { getChannelTypeIcon } from '@renderer/utils/agentSession'
import { cn } from '@renderer/utils/style'
import { normalizePermissionMode } from '@shared/ai/agentPermissionMode'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import type { AgentPermissionMode, AgentType } from '@shared/data/api/schemas/agents'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { ChannelStatus } from '@shared/data/types/channel'

const logger = loggerService.withContext('ChannelsSettings')
const channelPlatformOrder = new Map(CHANNEL_MENU_PLATFORMS.map(({ type }, index) => [type, index]))

// --------------- Types ---------------

type LogEntry = { timestamp: number; level: string; message: string; channelId: string }
// --------------- Helpers ---------------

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
  channel: ChannelData | null
  agents: ChannelAgentOption[]
  onClose: () => void
  onSave: (id: string, updates: ChannelUpdates) => Promise<boolean>
  showConfirm: boolean
  onDelete: (id: string) => void
}

/** An Agent a channel can bind to, with what decides which permission overrides the channel may pick. */
type ChannelAgentOption = { id: string; name: string; type: AgentType; permissionMode: AgentPermissionMode }

const ChannelEditModal: FC<EditModalProps> = ({ open, channel, agents, onClose, onSave, onDelete, showConfirm }) => {
  const { t } = useTranslation()
  const agentSelectId = useId()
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

  const saves = useRef(new Map<string, Promise<boolean>>())
  const pending = useRef(new Set<Promise<boolean>>())
  const revision = useRef(0)
  useEffect(() => {
    revision.current++
    saves.current.clear()
    pending.current.clear()
  }, [open, channel?.id])

  const handleUpdate = useCallback(
    (updates: ChannelUpdates) => {
      if (!channel) return
      const save = onSave(channel.id, updates)
      if (!showConfirm) return
      revision.current++
      pending.current.add(save)
      void save.then(() => pending.current.delete(save))
      const fields = updates.config
        ? Object.keys(updates.config).filter((key) => updates.config?.[key] !== channel.config[key])
        : Object.keys(updates.configPatch ?? updates)
      for (const field of fields) saves.current.set(field, save)
    },
    [channel, onSave, showConfirm]
  )

  const confirm = async () => {
    const version = revision.current
    await Promise.all(pending.current)
    const results = await Promise.all(saves.current.values())
    if (version === revision.current && results.every(Boolean)) onClose()
  }

  const handleAgentChange = useCallback(
    (value: string) => {
      const nextAgentId = value === NO_AGENT_VALUE ? null : value
      setAgentId(nextAgentId)
      handleUpdate({ agentId: nextAgentId })
    },
    [handleUpdate]
  )

  const handleWorkspaceChange = useCallback(
    (nextWorkspaceId: string | null) => {
      setWorkspaceId(nextWorkspaceId)
      handleUpdate({
        workspace:
          nextWorkspaceId === null
            ? { type: AGENT_WORKSPACE_TYPE.SYSTEM }
            : { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: nextWorkspaceId }
      })
    },
    [handleUpdate]
  )

  const boundAgent = agents.find((agent) => agent.id === agentId)
  const isSystemWorkspace = workspaceId === null
  const selectedWorkspace =
    !isSystemWorkspace && workspaceId ? workspaces?.find((w) => w.id === workspaceId) : undefined
  const workspaceLabel = isSystemWorkspace
    ? t('agent.session.workspace_selector.no_project')
    : (selectedWorkspace?.name ?? workspaceId)

  return (
    <ChannelConfigDialog
      open={open}
      channel={channel}
      onClose={onClose}
      settingsLayout
      onConfirm={showConfirm ? confirm : undefined}
      onFieldEdit={(key) => {
        revision.current++
        saves.current.delete(key)
      }}
      onConfigChange={handleUpdate}
      // Only modes the bound Agent's runtime can run, so Pi never offers Plan.
      agentPermissionMode={boundAgent?.permissionMode}
      permissionModes={boundAgent ? AGENT_RUNTIME_CAPABILITIES[boundAgent.type].permissionModes : undefined}
      onRemove={() => channel && onDelete(channel.id)}>
      <div className="contents">
        <Label htmlFor={agentSelectId} className="font-normal text-sm">
          {t('agent.channels.bindAgent')}
        </Label>
        <Select value={agentId ?? NO_AGENT_VALUE} onValueChange={handleAgentChange}>
          <SelectTrigger id={agentSelectId} size="sm" className="h-8 w-full min-w-0">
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
        <div className="contents">
          <span className="text-sm">{t('agent.session.display.workdir')}</span>
          <WorkspaceSelector
            value={workspaceId}
            onChange={handleWorkspaceChange}
            align="end"
            trigger={
              <Button
                variant="ghost"
                size="sm"
                className="h-8 min-w-0 max-w-full justify-self-end gap-1 px-1.5 text-muted-foreground">
                {isSystemWorkspace ? (
                  <CircleSlash className="size-3.5" />
                ) : (
                  <WorkspaceIcon icon={selectedWorkspace?.icon} size={14} />
                )}
                <span className="min-w-0 truncate">{workspaceLabel}</span>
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

function ChannelPlatformIcon({ type, className }: { type: string; className?: string }) {
  const icon = getChannelTypeIcon(type)
  return icon ? <img src={icon} alt="" className={cn('shrink-0 rounded object-contain', className)} /> : null
}

const channelPublicIdFields: Partial<Record<ChannelData['type'], string>> = {
  feishu: 'app_id',
  qq: 'app_id',
  dingtalk: 'client_id',
  wecom: 'bot_id'
}

const ChannelInstanceRow: FC<{
  channel: ChannelData
  agentName: string | undefined
  duplicateName: boolean
  connectionStatus: ChannelStatus | undefined
  onEdit: () => void
  onDelete: () => void
  onToggle: (active: boolean) => void
  onShowLogs: () => void
}> = ({ channel, agentName, duplicateName, connectionStatus, onEdit, onDelete, onToggle, onShowLogs }) => {
  const { t } = useTranslation()
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const platform = CHANNEL_MENU_PLATFORMS.find(({ type }) => type === channel.type)
  const platformName =
    channel.type === 'feishu'
      ? t(channel.config.domain === 'lark' ? 'agent.channels.feishu.domainLark' : 'agent.channels.feishu.domainFeishu')
      : platform
        ? t(platform.titleKey)
        : channel.type
  const publicIdField = channelPublicIdFields[channel.type]
  const publicId = publicIdField ? channel.config[publicIdField] : undefined
  const identifier =
    typeof publicId === 'string' && publicId
      ? publicId.length > 12
        ? `${publicId.slice(0, 6)}…${publicId.slice(-4)}`
        : publicId
      : undefined
  const metadata = [platformName, agentName, identifier, duplicateName ? channel.id.slice(-8) : undefined]
    .filter(Boolean)
    .join(' · ')
  const actionName = duplicateName ? `${channel.name} · ${metadata}` : channel.name
  const isConnected = channel.isActive && connectionStatus?.connected
  const connectionError = channel.isActive && !isConnected ? connectionStatus?.error : undefined

  return (
    <SettingRow role="listitem" className="min-h-14 flex-nowrap gap-3 border-b border-border/70 py-2 last:border-b-0">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <ChannelPlatformIcon type={channel.type} className="size-6" />
        <div className="min-w-0">
          <OverflowTitle title={channel.name}>
            <div className="truncate text-sm font-medium">{channel.name}</div>
          </OverflowTitle>
          <OverflowTitle title={metadata}>
            <div className="truncate text-xs text-muted-foreground">{metadata}</div>
          </OverflowTitle>
        </div>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-3">
        {connectionError ? (
          <Tooltip content={connectionError} asChild>
            <span tabIndex={0} className="text-xs text-error">
              {t('agent.channels.error')}
            </span>
          </Tooltip>
        ) : (
          <span className={cn('text-xs', isConnected ? 'text-success' : 'text-muted-foreground')}>
            {t(
              isConnected
                ? 'agent.channels.connected'
                : channel.isActive
                  ? 'library.config.dialogs.create.result.empty.not_connected'
                  : 'common.disabled'
            )}
          </span>
        )}
        <Switch aria-label={actionName} checked={channel.isActive} onCheckedChange={onToggle} />
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`${t('common.more')} ${actionName}`}
              className="size-8 text-muted-foreground hover:text-foreground">
              <Ellipsis className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onEdit}>
              <Pencil />
              {t('common.edit')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onShowLogs}>
              <FileText />
              {t('agent.channels.logs')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => setDeleteConfirmOpen(true)}>
              <Trash2 />
              {t('common.delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <ConfirmDialog
        open={deleteConfirmOpen}
        onOpenChange={setDeleteConfirmOpen}
        title={t('agent.channels.deleteConfirm', { name: actionName })}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive
        onConfirm={onDelete}
      />
    </SettingRow>
  )
}

const ChannelsSettings: FC = () => {
  const { t } = useTranslation()
  const { channels, error, isLoading, refetch, mutate, createChannel, updateChannel, deleteChannel } = useChannels()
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

  const channelList = useMemo<ChannelData[]>(() => {
    const sortedChannels = channels.toSorted((left, right) => {
      const leftOrder = channelPlatformOrder.get(left.type) ?? channelPlatformOrder.size
      const rightOrder = channelPlatformOrder.get(right.type) ?? channelPlatformOrder.size
      return leftOrder - rightOrder
    })
    return sortedChannels.map((ch) => ({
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
    }))
  }, [channels])

  const [editingChannelId, setEditingChannelId] = useState<string | null>(null)
  const [isEditModalOpen, setIsEditModalOpen] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [isAdding, setIsAdding] = useState(false)
  const editingChannel = channelList.find((ch) => ch.id === editingChannelId) ?? null

  const openEditModal = useCallback((channelId: string, confirmAfterAdd = false) => {
    setShowConfirm(confirmAfterAdd)
    setEditingChannelId(channelId)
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
    const hasNewConnection = Object.values(statuses).some(
      (status) => status.connected && !previousStatuses.current[status.channelId]?.connected
    )
    previousStatuses.current = statuses
    if (hasNewConnection) void mutate()
  }, [mutate, statuses])

  useIpcOn('channel.feishu.qr_login', (data) => {
    if (data.status === 'confirmed') {
      void mutate()
    }
  })

  const handleAdd = async (platform: AvailableChannel) => {
    if (isAdding) return
    setIsAdding(true)
    try {
      const existingCount = channels.filter(({ type }) => type === platform.type).length
      const newChannel = await createChannel({
        type: platform.type,
        name: existingCount ? `${platform.name} ${existingCount + 1}` : platform.name,
        workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM },
        config: platform.defaultConfig,
        // Binding an active Feishu or WeChat channel starts QR registration.
        isActive: platform.type === 'feishu' || platform.type === 'wechat'
      } as never)
      if (newChannel) openEditModal(newChannel.id, true)
    } finally {
      setIsAdding(false)
    }
  }

  const handleSave = useCallback(
    async (channelId: string, updates: ChannelUpdates) => {
      if (!channelList.some((ch) => ch.id === channelId)) return false

      const apiUpdates: Record<string, unknown> = {}
      if (updates.name !== undefined) apiUpdates.name = updates.name
      if (updates.agentId !== undefined) apiUpdates.agentId = updates.agentId
      if (updates.workspace !== undefined) apiUpdates.workspace = updates.workspace
      if (updates.configPatch !== undefined) apiUpdates.configPatch = updates.configPatch
      if (updates.config !== undefined) apiUpdates.config = updates.config
      if (updates.isActive !== undefined) apiUpdates.isActive = updates.isActive
      if (updates.permissionMode !== undefined) apiUpdates.permissionMode = updates.permissionMode

      return (await updateChannel(channelId, apiUpdates)) !== null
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

  const channelNameCounts = new Map<string, number>()
  for (const channel of channelList) {
    channelNameCounts.set(channel.name, (channelNameCounts.get(channel.name) ?? 0) + 1)
  }
  const hasChannels = channelList.length > 0

  return (
    <>
      <SettingsContentColumn>
        <SettingsPageHeader
          title={t('settings.channels.title')}
          actionLayout="toolbar"
          action={
            hasChannels && (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" className="h-8" loading={isAdding}>
                    <Plus />
                    {t('common.add')}
                    <ChevronDown />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="grid w-64 max-w-[calc(100vw-2rem)] grid-cols-2 gap-1">
                  {CHANNEL_MENU_PLATFORMS.map((platform) => (
                    <DropdownMenuItem
                      key={platform.type}
                      className="min-h-9 min-w-0"
                      disabled={!platform.available}
                      onSelect={() => void handleAdd(platform)}>
                      <ChannelPlatformIcon type={platform.type} className="size-5" />
                      <span className="truncate">{t(platform.titleKey)}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )
          }
        />
        <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
          <SettingDivider className={settingsFlatDividerClassName} />
          {isLoading ? (
            <div className="flex justify-center py-6">
              <Spinner text={t('common.loading')} />
            </div>
          ) : hasChannels ? (
            <div role="list" aria-label={t('chat.profile_pane.channels.added')}>
              {channelList.map((channel) => (
                <ChannelInstanceRow
                  key={channel.id}
                  channel={channel}
                  duplicateName={(channelNameCounts.get(channel.name) ?? 0) > 1}
                  agentName={agents.find(({ id }) => id === channel.agentId)?.name}
                  connectionStatus={statuses[channel.id]}
                  onEdit={() => openEditModal(channel.id)}
                  onDelete={() => handleDelete(channel.id)}
                  onToggle={(active) => handleToggle(channel.id, active)}
                  onShowLogs={() => setLogChannel({ id: channel.id, name: channel.name })}
                />
              ))}
            </div>
          ) : error ? (
            <SettingRow className="py-2">
              <span role="alert" className="text-sm text-muted-foreground">
                {t('chat.profile_pane.channels.load_failed')}
              </span>
              <Button variant="outline" onClick={() => void refetch()}>
                {t('common.retry')}
              </Button>
            </SettingRow>
          ) : (
            <section aria-label={t('chat.profile_pane.channels.available')} className="space-y-3 py-2">
              <p className="text-sm text-muted-foreground">{t('chat.profile_pane.channels.available')}</p>
              <div className="grid grid-cols-2 gap-2 @lg/settings:grid-cols-4">
                {CHANNEL_MENU_PLATFORMS.map((platform) => (
                  <Button
                    key={platform.type}
                    variant="outline"
                    className="min-w-0 justify-start"
                    disabled={isAdding || !platform.available}
                    onClick={() => void handleAdd(platform)}>
                    <ChannelPlatformIcon type={platform.type} className="size-4" />
                    {t(platform.titleKey)}
                  </Button>
                ))}
              </div>
            </section>
          )}
          <SettingDivider className={settingsFlatDividerClassName} />
        </SettingGroup>
      </SettingsContentColumn>

      <ChannelEditModal
        open={isEditModalOpen}
        channel={editingChannel}
        agents={agents}
        onClose={closeEditModal}
        onSave={handleSave}
        showConfirm={showConfirm}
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

export default ChannelsSettings
