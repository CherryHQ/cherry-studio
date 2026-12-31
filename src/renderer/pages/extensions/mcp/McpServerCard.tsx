import { ArrowUpRight } from 'lucide-react'
import type React from 'react'
import type { FC } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { FallbackProps } from '@cherrystudio/ui'
import { Badge, Button, Switch, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { settingsFlatDividerClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingRow } from '@renderer/components/SettingsPrimitives'
import { useMcpRuntimeStatus } from '@renderer/hooks/useMcpRuntimeStatus'
import { useMcpServerMutations } from '@renderer/hooks/useMcpServer'
import { getMcpTypeLabelKey } from '@renderer/i18n/label'
import { ipcApi } from '@renderer/ipc'
import { toastAppError } from '@renderer/services/AppErrorDetailService'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'
import type { UpdateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpRuntimeStatus } from '@shared/data/cache/cacheValueTypes'
import type { McpServer } from '@shared/data/types/mcpServer'

import { useMcpServerTrust } from './useMcpServerTrust'

const logger = loggerService.withContext('McpServerCard')

interface McpServerCardProps {
  server: McpServer
  displayName?: string
  onEdit: () => void
}

const McpServerCard: FC<McpServerCardProps> = ({ server, displayName = server.name, onEdit }) => {
  const { updateMcpServer, removeMcpServer } = useMcpServerMutations(server.id)
  const [loading, setLoading] = useState(false)
  const [version, setVersion] = useState<string | null>(null)
  const versionRequestSeqRef = useRef(0)
  const runtimeStatus = useMcpRuntimeStatus(server.id, server.isActive)
  const authRequired = server.isActive && runtimeStatus.state === 'error' && Boolean(runtimeStatus.authRequired)

  const updateServerBody = useCallback((body: UpdateMcpServerDto) => updateMcpServer({ body }), [updateMcpServer])

  const { ensureServerTrusted } = useMcpServerTrust(updateServerBody)
  const { t } = useTranslation()

  // The list only reads existing connections; connecting here would start OAuth for every card.
  const fetchServerVersion = useCallback(async (s: McpServer, connect = false) => {
    if (!s.isActive) return
    const seq = ++versionRequestSeqRef.current
    try {
      const v = await ipcApi.request('mcp.server.get_version', { serverId: s.id, connect })
      if (versionRequestSeqRef.current === seq) {
        setVersion(v)
      }
    } catch {
      if (versionRequestSeqRef.current === seq) {
        setVersion(null)
      }
    }
  }, [])

  useEffect(() => {
    return () => {
      versionRequestSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (server.isActive) {
      void fetchServerVersion(server)
    } else {
      versionRequestSeqRef.current += 1
      setVersion(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.isActive, server.id, runtimeStatus.state, runtimeStatus.lastCheckedAt, fetchServerVersion])

  const handleToggleActive = useCallback(
    async (active: boolean) => {
      if (server.sourcePluginEnabled === false) return
      let serverForUpdate = server
      if (active) {
        const trustedServer = await ensureServerTrusted(server)
        if (!trustedServer) return
        serverForUpdate = trustedServer
      }

      setLoading(true)
      logger.debug('toggle activate', { serverId: serverForUpdate.id, active })
      try {
        if (active) {
          const saved = await updateMcpServer({ body: { isActive: true } })
          if (!saved.isActive) return
          try {
            await fetchServerVersion(saved, false)
            await ipcApi.request('mcp.server.refresh_tools', { serverId: serverForUpdate.id })
          } catch (error: any) {
            toast.errorFromException(error, { category: 'mcp', mcpServer: server })
          }
        } else {
          await updateMcpServer({ body: { isActive: false } })
          await ipcApi.request('mcp.server.stop', { serverId: serverForUpdate.id })
          setVersion(null)
        }
      } catch (error: any) {
        toast.errorFromException(error, { category: 'mcp', mcpServer: server })
      } finally {
        setLoading(false)
      }
    },
    [server, ensureServerTrusted, fetchServerVersion, updateMcpServer]
  )

  const handleDelete = useCallback(async () => {
    try {
      const confirmed = await popup.confirm({
        title: t('settings.mcp.deleteServer'),
        content: t('settings.mcp.deleteServerConfirm'),
        centered: true
      })
      if (!confirmed) return

      await removeMcpServer()
      toast.success(t('settings.mcp.deleteSuccess'))
    } catch (error: any) {
      toastAppError(t('settings.mcp.deleteError'), error, {
        source: 'mcp',
        operation: 'mcp.delete',
        recordId: server.id
      })
    }
  }, [removeMcpServer, t, server.id])

  const handleOpenUrl = useCallback(
    (event: React.MouseEvent) => {
      event.stopPropagation()

      if (server.providerUrl) {
        void openExternalWebsite(server.providerUrl)
      }
    },
    [server.providerUrl]
  )

  const typeLabel = t(getMcpTypeLabelKey(server.type ?? 'stdio'))

  const getTypeBadgeClass = () => {
    switch (server.type) {
      case 'sse':
        return 'border-success-border bg-success-subtle text-success-subtle-foreground'
      case 'streamableHttp':
        return 'border-info-border bg-info-subtle text-info-subtle-foreground'
      default:
        return 'bg-muted text-muted-foreground'
    }
  }

  const handleRowClick = useCallback(() => {
    onEdit()
  }, [onEdit])

  const handleToolbarClick = useCallback((event: React.MouseEvent) => {
    event.stopPropagation()
  }, [])

  const handleAuthorize = useCallback(
    async (event: React.MouseEvent) => {
      event.stopPropagation()
      setLoading(true)
      try {
        await ipcApi.request('mcp.server.authorize', { serverId: server.id })
        await fetchServerVersion(server, false)
      } catch (error: any) {
        toast.errorFromException(error, { category: 'mcp', mcpServer: server })
      } finally {
        setLoading(false)
      }
    },
    [fetchServerVersion, server]
  )

  const isLoading = loading
  const isPluginManaged = Boolean(server.sourcePluginId) || server.installSource === 'plugin'

  const Fallback = useCallback(
    (props: FallbackProps) => {
      const { error } = props

      return (
        <ErrorNotice
          title={t('error.boundary.mcp.invalid')}
          action={isPluginManaged ? undefined : { label: t('common.delete'), onClick: () => void handleDelete() }}
          detail={
            <ErrorDetailAction
              error={error}
              message={t('error.boundary.mcp.invalid')}
              operation="mcp.server.render"
              recordId={server.id}
              source="mcp"
            />
          }
        />
      )
    },
    [handleDelete, isPluginManaged, server.id, t]
  )

  return (
    <>
      <ErrorBoundary fallbackComponent={Fallback}>
        <SettingRow onClick={handleRowClick} className="cursor-pointer flex-nowrap gap-3" data-slot="mcp-server-row">
          <ServerNameCell>
            {server.logoUrl && <ServerLogo src={server.logoUrl} alt={displayName} />}
            <ServerNameText
              title={displayName}
              className={server.isActive ? 'text-foreground' : 'text-muted-foreground'}>
              {displayName}
            </ServerNameText>
            {isPluginManaged && (
              <MetaBadge className="shrink-0 bg-secondary text-muted-foreground">
                {t('settings.mcp.managedByPluginBadge')}
              </MetaBadge>
            )}
            {runtimeStatus.state === 'error' && server.isActive ? (
              <Tooltip
                content={
                  authRequired
                    ? t('settings.mcp.runtimeStatus.authRequired')
                    : t('settings.mcp.runtimeStatus.unavailable')
                }>
                <ActiveDot $state="error" />
              </Tooltip>
            ) : (
              <ActiveDot $state={server.isActive ? runtimeStatus.state : 'disabled'} />
            )}
          </ServerNameCell>

          <MutedCell>{version || '—'}</MutedCell>

          <div className="flex w-24 shrink-0 justify-end">
            <MetaBadge className={getTypeBadgeClass()}>{typeLabel}</MetaBadge>
          </div>

          <SourceCell>
            {server.providerUrl && (
              <Tooltip content={t('marketplace.open_website')} asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('marketplace.open_website')}
                  className="size-7 rounded-md text-muted-foreground shadow-none hover:text-foreground"
                  onClick={handleOpenUrl}>
                  <ArrowUpRight size={13} />
                </Button>
              </Tooltip>
            )}
          </SourceCell>

          <ToolbarWrapper onClick={handleToolbarClick}>
            {authRequired && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={isLoading}
                onClick={handleAuthorize}>
                {t('settings.mcp.oauth.signIn')}
              </Button>
            )}
            <Switch
              aria-label={displayName}
              checked={server.isActive}
              key={server.id}
              disabled={isLoading || server.sourcePluginEnabled === false}
              size="xs"
              onCheckedChange={handleToggleActive}
            />
          </ToolbarWrapper>
        </SettingRow>
      </ErrorBoundary>
      <SettingDivider className={settingsFlatDividerClassName} />
    </>
  )
}

const ServerNameCell = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex min-w-0 flex-1 items-center gap-2.5', className)} {...props} />
)

const ServerNameText = ({ className, ...props }: React.ComponentPropsWithoutRef<'span'>) => (
  <span className={cn('min-w-0 truncate text-[14px] leading-5', className)} {...props} />
)

const ServerLogo = ({ className, ...props }: React.ComponentPropsWithoutRef<'img'>) => (
  <img className={cn('size-5 shrink-0 rounded object-cover', className)} {...props} />
)

const MutedCell = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div
    className={cn(
      'hidden w-16 shrink-0 truncate text-right text-sm text-muted-foreground tabular-nums min-[1180px]:block',
      className
    )}
    {...props}
  />
)

const SourceCell = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex w-7 shrink-0 items-center justify-end', className)} {...props} />
)

const ToolbarWrapper = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('ml-auto flex shrink-0 items-center justify-end gap-2', className)} {...props} />
)

const ActiveDot = ({
  $state,
  className,
  ...props
}: React.ComponentPropsWithoutRef<'div'> & { $state: McpRuntimeStatus['state'] }) => (
  <div
    className={cn(
      'size-1.5 shrink-0 rounded-full',
      $state === 'connected' && 'bg-success',
      $state === 'ready' && 'bg-foreground',
      $state === 'connecting' && 'bg-warning',
      $state === 'error' && 'bg-error',
      $state === 'disabled' && 'bg-muted-foreground/30',
      className
    )}
    {...props}
  />
)

const MetaBadge = ({ className, ...props }: React.ComponentPropsWithoutRef<typeof Badge>) => (
  <Badge
    variant="secondary"
    className={cn('h-5 max-w-full rounded-md border-transparent px-2 text-[11px] leading-none', className)}
    {...props}
  />
)

export default McpServerCard
