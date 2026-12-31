import { useNavigate, useSearch } from '@tanstack/react-router'
import { ChevronDown, Filter, Plus } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  EmptyState,
  ScrollArea,
  Sortable,
  useDndReorder
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import CollapsibleSearchBar from '@renderer/components/CollapsibleSearchBar'
import EnvironmentDependencies from '@renderer/components/dependencies/EnvironmentDependencies'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import AddMcpServerModal from '@renderer/components/mcp/AddMcpServerModal'
import QuickCreateMcpServerDialog from '@renderer/components/mcp/QuickCreateMcpServerDialog'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import {
  SettingDivider,
  SettingGroup,
  SettingsContentBody,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { matchKeywordsInString } from '@renderer/utils/match'
import { isExportableMcpServer, serializeMcpServersForExport } from '@renderer/utils/mcpTransfer'
import { getPluginMcpDisplayName } from '@renderer/utils/pluginDisplay'
import { cn } from '@renderer/utils/style'
import type { CreateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { ProtocolMcpInstallRequest } from '@shared/data/types/mcpProtocolInstall'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isBrowserMcpServer } from '@shared/utils/mcp'

import McpProtocolInstallDialog from './McpProtocolInstallDialog'
import McpServerCard from './McpServerCard'

const logger = loggerService.withContext('McpServersList')

type ImportMethod = 'json' | 'dxt' | 'mcpb'
type McpServerFilter = 'all' | 'enabled' | 'disabled' | 'stdio' | 'sse' | 'streamableHttp' | 'builtin'
const FILTER_OPTIONS: { value: McpServerFilter; labelKey?: string; label?: string }[] = [
  { value: 'all', labelKey: 'models.all' },
  { value: 'enabled', labelKey: 'common.enabled' },
  { value: 'disabled', labelKey: 'common.disabled' },
  { value: 'stdio', label: 'STDIO' },
  { value: 'sse', label: 'SSE' },
  { value: 'streamableHttp', labelKey: 'settings.mcp.types.streamableHttp' },
  { value: 'builtin', labelKey: 'settings.mcp.builtinServers' }
]

const McpServersList: FC = () => {
  const { mcpServers, addMcpServer, importMcpServers, reorderMcpServers, refetch } = useMcpServers()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const extensionsCtx = useOptionalExtensionsContext()
  const pluginServerNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const plugin of extensionsCtx?.pluginsCatalog ?? []) {
      if (!plugin.official) continue
      for (const server of plugin.mcpServers) {
        if (server.installedServerId) names.set(server.installedServerId, getPluginMcpDisplayName(plugin, server, t))
      }
    }
    return names
  }, [extensionsCtx?.pluginsCatalog, t])
  const search: { protocolInstallRequestId?: string } = useSearch({ strict: false })
  const [isAddModalVisible, setIsAddModalVisible] = useState(false)
  const [isAddMenuOpen, setIsAddMenuOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [isFilterMenuOpen, setIsFilterMenuOpen] = useState(false)
  const [isQuickCreateOpen, setIsQuickCreateOpen] = useState(false)
  const [modalType, setModalType] = useState<ImportMethod>('json')
  const [filter, setFilter] = useState<McpServerFilter>('all')
  const [protocolInstallQueue, setProtocolInstallQueue] = useState<ProtocolMcpInstallRequest[]>([])
  const protocolInstallQueueRef = useRef<ProtocolMcpInstallRequest[]>([])
  const pendingAutoEnableServerIdRef = useRef<string | null>(null)
  const protocolInstallRequest = protocolInstallQueue[0]
  const [displayedProtocolRequestId, setDisplayedProtocolRequestId] = useState<string | null>(null)
  const displayedProtocolRequest = protocolInstallQueue.find(
    (request) => request.requestId === displayedProtocolRequestId
  )
  const protocolDialog = useExitPresence(displayedProtocolRequest ?? null)

  const [searchText, setSearchText] = useState('')
  // Keep typing responsive: the list re-filters on the deferred value.
  const deferredSearchText = useDeferredValue(searchText)

  const updateProtocolInstallQueue = useCallback(
    (update: (queue: ProtocolMcpInstallRequest[]) => ProtocolMcpInstallRequest[]) => {
      const nextQueue = update(protocolInstallQueueRef.current)
      protocolInstallQueueRef.current = nextQueue
      setProtocolInstallQueue(nextQueue)
      return nextQueue
    },
    []
  )

  useEffect(() => {
    void ipcApi.request('mcp.protocol_install.list_pending').then(
      (requests) => updateProtocolInstallQueue(() => requests),
      (error) => logger.error('Failed to list MCP protocol install requests', error as Error)
    )
  }, [search.protocolInstallRequestId, updateProtocolInstallQueue])

  const removeProtocolInstallRequest = useCallback(
    (requestId: string) => {
      return updateProtocolInstallQueue((queue) => queue.filter((request) => request.requestId !== requestId))
    },
    [updateProtocolInstallQueue]
  )

  const openProtocolServer = useCallback(
    (serverId: string) => {
      void navigate({
        to: '/app/marketplace/mcp/$serverId',
        params: { serverId },
        search: { autoEnable: 'true' }
      })
    },
    [navigate]
  )

  useEffect(() => {
    if (protocolDialog.isPresent) return
    setDisplayedProtocolRequestId(protocolInstallRequest?.requestId ?? null)
    if (protocolInstallRequest || !pendingAutoEnableServerIdRef.current) return
    const serverId = pendingAutoEnableServerIdRef.current
    pendingAutoEnableServerIdRef.current = null
    openProtocolServer(serverId)
  }, [openProtocolServer, protocolDialog.isPresent, protocolInstallRequest])

  const handleProtocolInstallClose = useCallback(async () => {
    if (!displayedProtocolRequest) return

    try {
      await ipcApi.request('mcp.protocol_install.cancel', { requestId: displayedProtocolRequest.requestId })
    } catch (error) {
      logger.error('Failed to cancel MCP protocol install request', error as Error)
      return
    }

    removeProtocolInstallRequest(displayedProtocolRequest.requestId)
  }, [displayedProtocolRequest, removeProtocolInstallRequest])

  const filteredMcpServers = useMemo(() => {
    const keywords = deferredSearchText.toLowerCase().split(/\s+/).filter(Boolean)

    return mcpServers.filter((server) => {
      if (isBrowserMcpServer(server)) return false
      if (filter === 'enabled' && !server.isActive) return false
      if (filter === 'disabled' && server.isActive) return false
      if (filter === 'stdio' && server.type !== 'stdio') return false
      if (filter === 'sse' && server.type !== 'sse') return false
      if (filter === 'streamableHttp' && server.type !== 'streamableHttp') return false
      if (filter === 'builtin' && server.installSource !== 'builtin') return false

      if (keywords.length === 0) return true

      const searchTarget = `${pluginServerNames.get(server.id) ?? ''} ${server.name} ${server.description} ${server.tags?.join(' ')} ${server.provider ?? ''}`
      return matchKeywordsInString(keywords, searchTarget)
    })
  }, [deferredSearchText, filter, mcpServers, pluginServerNames])

  const { primaryServers, pluginServers } = useMemo(() => {
    const primary: McpServer[] = []
    const plugins: McpServer[] = []
    for (const server of filteredMcpServers) {
      if (server.sourcePluginId) plugins.push(server)
      else primary.push(server)
    }
    return { primaryServers: primary, pluginServers: plugins }
  }, [filteredMcpServers])

  const { onSortEnd } = useDndReorder({
    originalList: mcpServers,
    filteredList: primaryServers,
    onUpdate: reorderMcpServers,
    itemKey: 'id'
  })

  const scrollRef = useRef<HTMLDivElement>(null)

  // 简单的滚动位置记忆
  useEffect(() => {
    // 恢复滚动位置
    const savedScroll = sessionStorage.getItem('mcp-list-scroll')
    if (savedScroll && scrollRef.current) {
      scrollRef.current.scrollTop = Number(savedScroll)
    }

    // 保存滚动位置
    const handleScroll = () => {
      if (scrollRef.current) {
        sessionStorage.setItem('mcp-list-scroll', String(scrollRef.current.scrollTop))
      }
    }

    const container = scrollRef.current
    container?.addEventListener('scroll', handleScroll)
    return () => container?.removeEventListener('scroll', handleScroll)
  }, [])

  const handleQuickCreate = useCallback(
    async (dto: CreateMcpServerDto) => {
      const newServer = await addMcpServer(dto)
      void navigate({ to: '/app/marketplace/mcp/$serverId', params: { serverId: newServer.id } })
      toast.success(t('settings.mcp.addSuccess'))
    },
    [addMcpServer, navigate, t]
  )

  const handleAddServerSuccess = useCallback(
    async (dtos: CreateMcpServerDto[]): Promise<McpServer[]> => {
      const created = await importMcpServers(dtos)
      setIsAddModalVisible(false)
      toast.success(t('settings.mcp.addSuccess'))
      return created
    },
    [importMcpServers, t]
  )

  const handleProtocolInstall = useCallback(async () => {
    if (!displayedProtocolRequest) return

    let createdServers: McpServer[]
    try {
      createdServers = await ipcApi.request('mcp.protocol_install.install', {
        requestId: displayedProtocolRequest.requestId
      })
    } catch (error) {
      logger.error('Failed to install MCP servers from protocol', error as Error)
      toast.error(t('settings.mcp.addError'))
      return
    }

    const lastCreatedServer = createdServers.at(-1)
    if (!lastCreatedServer) return

    void refetch().catch((error) =>
      logger.error('Failed to refresh MCP servers after protocol install', error as Error)
    )
    pendingAutoEnableServerIdRef.current = lastCreatedServer.id
    removeProtocolInstallRequest(displayedProtocolRequest.requestId)
    toast.success(t('settings.mcp.addSuccess'))
  }, [displayedProtocolRequest, refetch, removeProtocolInstallRequest, t])

  const handleManualAdd = useCallback(() => {
    setIsAddMenuOpen(false)
    setIsQuickCreateOpen(true)
  }, [])

  const handleImport = useCallback((importMethod: ImportMethod) => {
    setIsAddMenuOpen(false)
    setModalType(importMethod)
    setIsAddModalVisible(true)
  }, [])

  const handleExport = useCallback(async () => {
    setIsAddMenuOpen(false)
    if (exporting) return
    setExporting(true)
    try {
      const content = serializeMcpServersForExport(mcpServers)
      await window.api.file.save('mcp-servers.json', new TextEncoder().encode(content), {
        filters: [{ name: t('assistants.presets.import.file_filter'), extensions: ['json'] }]
      })
    } catch {
      toast.error(t('settings.mcp.exportFailed'))
    } finally {
      setExporting(false)
    }
  }, [exporting, mcpServers, t])

  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 flex-1 flex-col">
      <SettingsPageHeader
        title={t('settings.mcp.shortTitle')}
        help={t('settings.mcp.subtitle')}
        className="mb-0"
        actionLayout="toolbar"
        action={
          <>
            {!extensionsCtx && <EnvironmentDependencies mini />}
            <DropdownMenu open={isFilterMenuOpen} onOpenChange={setIsFilterMenuOpen}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('settings.mcp.filter.label')}
                  className={cn('size-8', filter === 'all' ? 'text-muted-foreground' : 'text-primary')}>
                  <Filter className="size-3.25" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-36">
                <DropdownMenuRadioGroup
                  value={filter}
                  onValueChange={(value) => {
                    setFilter(value as McpServerFilter)
                    setIsFilterMenuOpen(false)
                  }}>
                  {FILTER_OPTIONS.map((option) => (
                    <DropdownMenuRadioItem key={option.value} value={option.value}>
                      {option.label ?? t(option.labelKey!)}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <CollapsibleSearchBar
              onSearch={setSearchText}
              value={searchText}
              placeholder={t('common.search')}
              label={t('settings.mcp.search.tooltip')}
              variant="settings"
            />
            {extensionsCtx ? (
              <ExtensionsAddMenu context="mcp" />
            ) : (
              <DropdownMenu open={isAddMenuOpen} onOpenChange={setIsAddMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <Button variant="default" size="sm" className="h-8">
                    <Plus size={12} className="lucide-custom" />
                    <span>{t('common.add')}</span>
                    <ChevronDown size={12} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-40">
                  <DropdownMenuItem onSelect={handleManualAdd}>{t('settings.mcp.addServer.create')}</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => handleImport('json')}>
                    {t('settings.mcp.addServer.importFrom.json')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => handleImport('dxt')}>
                    {t('settings.mcp.addServer.importFrom.dxt')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => handleImport('mcpb')}>
                    {t('settings.mcp.addServer.importFrom.mcpb')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => void handleExport()}
                    disabled={exporting || !mcpServers.some(isExportableMcpServer)}>
                    {t('settings.mcp.exportAsJson')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
        }
      />
      <div className="shrink-0 px-4">
        <SettingDivider className={settingsFlatDividerClassName} />
      </div>
      {/* The top padding keeps the first row's focus halo inside the scroll clip; the margin cancels it. */}
      <ScrollArea
        viewportProps={{ ref: scrollRef }}
        className="-mt-[3px] min-h-0 flex-1"
        contentProps={{ className: 'pt-[3px]' }}>
        {filteredMcpServers.length === 0 ? (
          <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
            <EmptyState
              compact
              description={mcpServers.length === 0 ? t('settings.mcp.noServers') : t('common.no_results')}
              className="py-12"
            />
          </SettingGroup>
        ) : (
          <>
            {primaryServers.length > 0 && (
              <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
                <Sortable
                  items={primaryServers}
                  itemKey="id"
                  onSortEnd={onSortEnd}
                  layout="list"
                  horizontal={false}
                  listStyle={{ gap: 0 }}
                  // The row wrapper is the keyboard drag stop; the radius keeps its focus halo from being square.
                  itemStyle={{ transition: 'none', borderRadius: 'var(--radius-md)' }}
                  gap={0}
                  restrictions={{ scrollableAncestor: true }}
                  useDragOverlay
                  showGhost
                  renderItem={(server) => (
                    <McpServerCard
                      server={server}
                      onEdit={() => navigate({ to: '/app/marketplace/mcp/$serverId', params: { serverId: server.id } })}
                    />
                  )}
                />
              </SettingGroup>
            )}
            {pluginServers.length > 0 && (
              <SettingGroup
                variant="plain"
                className={cn(settingsFlatGroupClassName, primaryServers.length > 0 ? 'mt-6' : 'mt-0')}>
                <SettingTitle>{t('extensions.from_plugins_section')}</SettingTitle>
                <SettingDivider className={settingsFlatDividerClassName} />
                {pluginServers.map((server) => (
                  <McpServerCard
                    key={server.id}
                    server={server}
                    displayName={pluginServerNames.get(server.id)}
                    onEdit={() => navigate({ to: '/app/marketplace/mcp/$serverId', params: { serverId: server.id } })}
                  />
                ))}
              </SettingGroup>
            )}
          </>
        )}
      </ScrollArea>

      {!extensionsCtx && (
        <>
          <QuickCreateMcpServerDialog
            open={isQuickCreateOpen}
            onOpenChange={setIsQuickCreateOpen}
            onCreate={handleQuickCreate}
          />

          <AddMcpServerModal
            visible={isAddModalVisible}
            onClose={() => setIsAddModalVisible(false)}
            onSuccess={handleAddServerSuccess}
            initialImportMethod={modalType}
          />
        </>
      )}

      {protocolDialog.value && (
        <McpProtocolInstallDialog
          key={protocolDialog.value.requestId}
          open={displayedProtocolRequest !== undefined}
          servers={protocolDialog.value.servers}
          onClose={handleProtocolInstallClose}
          onInstall={handleProtocolInstall}
        />
      )}
    </SettingsContentBody>
  )
}

export default McpServersList
