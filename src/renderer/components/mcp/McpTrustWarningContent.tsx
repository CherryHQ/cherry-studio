import { useTranslation } from 'react-i18next'

import type { McpServer } from '@shared/data/types/mcpServer'
import { maskMcpUrl } from '@shared/utils/vault'
export type PreviewServer = Pick<McpServer, 'baseUrl' | 'command' | 'args' | 'cwd' | 'env' | 'headers'>

export const getCommandPreview = (server: Pick<McpServer, 'command' | 'args'>): string => {
  return [server.command, ...(server.args ?? [])]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(' ')
}

const formatKeyValues = (values: Record<string, string> | undefined, separator: string) =>
  Object.entries(values ?? {})
    .map(([key, value]) => `${key}${separator}${value}`)
    .join('\n')

const PreviewField = ({ label, value }: { label: string; value: string }) =>
  value ? (
    <div className="space-y-1">
      <div className="font-semibold">{label}</div>
      <pre className="rounded-md bg-muted p-2 break-all whitespace-pre-wrap">{value}</pre>
    </div>
  ) : null

export const McpServerConfigPreview = ({ server }: { server: PreviewServer }) => {
  const { t } = useTranslation()
  const baseUrl = maskMcpUrl(server.baseUrl?.trim() || '')
  const connectionPreview = baseUrl || getCommandPreview(server)
  const workingDirectory = !baseUrl && server.cwd?.trim() ? server.cwd : ''

  return (
    <div className="space-y-3">
      <PreviewField label={baseUrl ? t('settings.mcp.url') : t('settings.mcp.command')} value={connectionPreview} />
      <PreviewField label={t('settings.mcp.workingDirectory')} value={workingDirectory} />
      <PreviewField label={t('settings.mcp.env')} value={formatKeyValues(server.env, '=')} />
      <PreviewField label={t('settings.mcp.headers')} value={formatKeyValues(server.headers, ': ')} />
    </div>
  )
}

export const ProtocolInstallWarningContent = ({ message, server }: { message: string; server: PreviewServer }) => {
  return (
    <div className="flex max-h-[min(24rem,calc(100dvh-13rem))] flex-col gap-3 overflow-y-auto text-left">
      <p className="shrink-0">{message}</p>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <McpServerConfigPreview server={server} />
      </div>
    </div>
  )
}

export const McpImportTrustWarningContent = ({
  message,
  servers
}: {
  message: string
  servers: Array<Pick<McpServer, 'id' | 'name'> & PreviewServer>
}) => {
  if (servers.length === 1) {
    return <ProtocolInstallWarningContent message={message} server={servers[0]} />
  }

  return (
    <div className="flex max-h-[min(24rem,calc(100dvh-13rem))] flex-col gap-3 overflow-y-auto text-left">
      <p className="shrink-0">{message}</p>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        {servers.map((server) => (
          <div key={server.id} className="space-y-2 rounded-md border border-border p-3">
            <div className="font-medium">{server.name}</div>
            <McpServerConfigPreview server={server} />
          </div>
        ))}
      </div>
    </div>
  )
}
