import { useNavigate } from '@tanstack/react-router'
import { CircleXIcon, Ellipsis } from 'lucide-react'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  type FallbackProps,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { ExtensionIcon } from '@renderer/components/extensions/ExtensionIcon'
import { ExtensionListRow } from '@renderer/components/extensions/ExtensionListRow'
import DeleteIcon from '@renderer/components/icons/DeleteIcon'
import ContentPopup from '@renderer/components/popups/ContentPopup'
import { useMcpServerMutations } from '@renderer/hooks/useMcpServer'
import { useMcpServerActions } from '@renderer/hooks/useMcpServerActions'
import { getMcpTypeLabelKey } from '@renderer/i18n/label'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { openExternalWebsite } from '@renderer/services/website'
import { formatErrorMessage } from '@renderer/utils/error'
import type { UpdateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'

import { useMcpServerTrust } from './useMcpServerTrust'

interface McpServerCardProps {
  server: McpServer
  /** Market entry the server came from; picks its artwork. */
  entryId?: string
  displayName?: string
  description?: string
}

function McpServerCard({ server, entryId, displayName = server.name, description }: McpServerCardProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { updateMcpServer } = useMcpServerMutations(server.id)
  const updateServerBody = useCallback((body: UpdateMcpServerDto) => updateMcpServer({ body }), [updateMcpServer])
  const { ensureServerTrusted } = useMcpServerTrust(updateServerBody)
  const { status, authRequired, busy, setActive, authorize, remove } = useMcpServerActions(server, ensureServerTrusted)
  const isPluginManaged = Boolean(server.sourcePluginId) || server.installSource === 'plugin'
  const configure = () => void navigate({ to: '/app/marketplace/mcp/$serverId', params: { serverId: server.id } })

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
                <Button variant="destructive" size="sm" aria-label={t('common.delete')} onClick={() => void remove()}>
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
    [isPluginManaged, remove, t]
  )

  const failed = server.isActive && status.state === 'error' && !authRequired
  return (
    <ErrorBoundary fallbackComponent={Fallback}>
      <ExtensionListRow
        data-testid="mcp-server-row"
        icon={<ExtensionIcon id={entryId ?? server.name} logoUrl={server.logoUrl} dimmed={!server.isActive} />}
        name={displayName}
        muted={!server.isActive}
        meta={
          <>
            {t('marketplace.type.mcp')}
            {isPluginManaged ? ` · ${t('settings.mcp.managedByPluginBadge')}` : null}
            {failed ? (
              <Tooltip content={status.lastError || t('settings.mcp.runtimeStatus.error')}>
                <span className="ml-2 text-error">{t('settings.mcp.runtimeStatus.error')}</span>
              </Tooltip>
            ) : null}
          </>
        }
        description={description || server.description || t(getMcpTypeLabelKey(server.type ?? 'stdio'))}
        onOpen={configure}
        action={
          <>
            {authRequired ? (
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void authorize()}>
                {t('settings.mcp.oauth.signIn')}
              </Button>
            ) : null}
            <Switch
              size="sm"
              aria-label={displayName}
              checked={server.isActive}
              disabled={busy || server.sourcePluginEnabled === false}
              onCheckedChange={(active) => void setActive(active)}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="ml-2 size-8 rounded-full"
                  aria-label={`${t('common.more')}: ${displayName}`}>
                  <Ellipsis className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-36">
                {server.isActive ? (
                  <DropdownMenuItem onSelect={() => openRoute('/app/chat')}>
                    {t('marketplace.plugin.use_in_chat')}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onSelect={configure}>{t('marketplace.configure')}</DropdownMenuItem>
                {server.providerUrl ? (
                  <DropdownMenuItem onSelect={() => void openExternalWebsite(server.providerUrl!)}>
                    {t('marketplace.open_website')}
                  </DropdownMenuItem>
                ) : null}
                {isPluginManaged ? null : (
                  <DropdownMenuItem onSelect={() => void remove()}>{t('settings.plugins.uninstall')}</DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />
    </ErrorBoundary>
  )
}

export default McpServerCard
