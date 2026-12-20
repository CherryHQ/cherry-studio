import { CircleXIcon, ArrowUpRight } from 'lucide-react'
import type React from 'react'
import type { FC } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { FallbackProps } from '@cherrystudio/ui'
import { Alert, Badge, Button, Switch, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import DeleteIcon from '@renderer/components/icons/DeleteIcon'
import ContentPopup from '@renderer/components/popups/ContentPopup'
import { settingsFlatDividerClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingRow } from '@renderer/components/SettingsPrimitives'
import { useMcpRuntimeStatus } from '@renderer/hooks/useMcpRuntimeStatus'
import { useMcpServerMutations } from '@renderer/hooks/useMcpServer'
import { useRequestCalendarAccessOnEnable } from '@renderer/hooks/useRequestCalendarAccessOnEnable'
import { getMcpTypeLabelKey } from '@renderer/i18n/label'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { formatErrorMessage } from '@renderer/utils/error'
import { cn } from '@renderer/utils/style'
import type { UpdateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'

import { useMcpServerTrust } from './useMcpServerTrust'

const logger = loggerService.withContext('McpServerCard')

interface McpServerCardProps {
  server: McpServer
  onEdit: () => void
}

const McpServerCard: FC<McpServerCardProps> = ({ server, onEdit }) => {
  const { updateMcpServer, removeMcpServer } = useMcpServerMutations(server.id)
  const [loading, setLoading] = useState(false)
  const [version, setVersion] = useState<string | null>(null)
  const versionRequestSeqRef = useRef(0)
  const runtimeStatus = useMcpRuntimeStatus(server.id, server.isActive)
  const authRequired = server.isActive && runtimeStatus.state === 'error' && Boolean(runtimeStatus.authRequired)

  const updateServerBody = useCallback((body: UpdateMcpServerDto) => updateMcpServer({ body }), [updateMcpServer])

  const { ensureServerTrusted } = useMcpServerTrust(updateServerBody)
  const requestCalendarAccessOnEnable = useRequestCalendarAccessOnEnable()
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
      let serverForUpdate = server
      if (active) {
        const trustedServer = await ensureServerTrusted(server)
        if (!trustedServer) return
        serverForUpdate = trustedServer
      }

      setLoading(true)
      logger.debug('toggle activate', { serverId: serverForUpdate.id, active })
      if (active) await requestCalendarAccessOnEnable(serverForUpdate)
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
    [server, ensureServerTrusted, requestCalendarAccessOnEnable, fetchServerVersion, updateMcpServer]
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
      toast.error(`${t('settings.mcp.deleteError')}: ${error.message}`)
    }
  }, [removeMcpServer, t])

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

  const handleDeleteClick = useCallback(
    (event: React.MouseEvent) => {
      event.stopPropagation()
      void handleDelete()
    },
    [handleDelete]
  )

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
      const errorDetails = formatErrorMessage(error)

      const onClickDetails = () => {
        void ContentPopup.show({
          content: (
            <div
              style={{
                padding: 8,
                textWrap: 'pretty',
                fontFamily: 'monospace',
                userSelect: 'text',
                marginRight: 20,
                color: 'var(--error)'
              }}>
              {errorDetails}
            </div>
          )
        })
      }

      return (
        <Alert
          message={t('error.boundary.mcp.invalid')}
          showIcon
          type="error"
          style={{ height: 125, alignItems: 'flex-start', padding: 12, borderRadius: 'var(--radius-lg)' }}
          description={<div className="line-clamp-3 text-xs leading-5 text-error">{errorDetails}</div>}
          onClick={onClickDetails}
          action={
            <div className="flex items-center gap-1">
              <Button variant="destructive" size="sm" aria-label={t('error.boundary.details')} onClick={onClickDetails}>
                <Tooltip content={t('error.boundary.details')}>
                  <CircleXIcon size={16} />
                </Tooltip>
              </Button>
              {!isPluginManaged && (
                <Button variant="destructive" size="sm" aria-label={t('common.delete')} onClick={handleDeleteClick}>
                  <Tooltip content={t('common.delete')}>
                    <DeleteIcon size={16} />
                  </Tooltip>
                </Button>
              )}
            </div>
          }
        />
      )
    },
    [handleDeleteClick, isPluginManaged, t]
  )

  return (
    <>
      <ErrorBoundary fallbackComponent={Fallback}>
        <SettingRow onClick={handleRowClick} className="cursor-pointer flex-nowrap gap-3" data-slot="mcp-server-row">
          <ServerNameCell>
            {server.logoUrl && <ServerLogo src={server.logoUrl} alt={server.name} />}
            <ServerNameText
              title={server.name}
              className={server.isActive ? 'text-foreground' : 'text-muted-foreground'}>
              {server.name}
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
                    : runtimeStatus.lastError || t('settings.mcp.runtimeStatus.error', 'Error')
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
              aria-label={server.name}
              checked={server.isActive}
              key={server.id}
              disabled={isLoading}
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
}: React.ComponentPropsWithoutRef<'div'> & { $state: 'disabled' | 'connecting' | 'connected' | 'error' }) => (
  <div
    className={cn(
      'size-1.5 shrink-0 rounded-full',
      $state === 'connected' && 'bg-success',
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
