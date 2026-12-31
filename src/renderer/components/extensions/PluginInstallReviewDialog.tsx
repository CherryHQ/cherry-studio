import { useTranslation } from 'react-i18next'

import { quoteShellToken } from '@cherrystudio/agent-runtime/tools'
import {
  Alert,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ScrollArea
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import type { PluginInstallPreview } from '@shared/ipc/schemas/plugin'
import { isStandaloneSkillWrapperPlugin } from '@shared/utils/pluginClassification'

function getTransportLabel(type: 'stdio' | 'sse' | 'streamableHttp'): string {
  if (type === 'streamableHttp') return 'Streamable HTTP'
  if (type === 'sse') return 'SSE'
  return 'stdio'
}

function getTransportBadgeClass(type: 'stdio' | 'sse' | 'streamableHttp'): string {
  if (type === 'sse') return 'border border-success-border bg-success-subtle text-success-subtle-foreground'
  if (type === 'streamableHttp') return 'border border-info-border bg-info-subtle text-info-subtle-foreground'
  return 'border-0 bg-muted text-muted-foreground'
}

export function PluginInstallReviewHeader({
  preview,
  className
}: {
  preview: PluginInstallPreview
  className?: string
}) {
  const { t } = useTranslation()
  const standalone = isStandaloneSkillWrapperPlugin({ ...preview, id: preview.pluginId, builtin: false })

  return (
    <DialogHeader className={className}>
      <DialogTitle>
        {standalone ? t('extensions.install.skill.review_title') : t('settings.plugins.installReviewTitle')}
      </DialogTitle>
      <DialogDescription>
        {standalone ? t('extensions.install.skill.review_description') : t('settings.plugins.installReviewDescription')}
      </DialogDescription>
    </DialogHeader>
  )
}

export interface PluginInstallReviewContentProps {
  readonly preview: PluginInstallPreview
  readonly errorMessage?: string | null
}

/** Shared summary of skills, MCP servers, stdio command warnings, and diagnostics for a staged plugin preview. */
export function PluginInstallReviewContent(props: PluginInstallReviewContentProps) {
  return (
    <ScrollArea
      className="-mx-1 max-h-[55vh] min-h-16"
      viewportProps={{ role: 'region', 'aria-label': props.preview.display.displayName, tabIndex: 0 }}
      contentProps={{ className: 'flex flex-col gap-4 px-1 py-0.5' }}>
      <PluginInstallReviewBody {...props} />
    </ScrollArea>
  )
}

export function PluginInstallReviewBody({ preview, errorMessage }: PluginInstallReviewContentProps) {
  const { t } = useTranslation()
  const hasStdioServer = preview.mcpServers.some((server) => server.type === 'stdio')

  return (
    <>
      <div className="flex items-start gap-3">
        {preview.display.logoDataUrl && (
          <img
            src={preview.display.logoDataUrl}
            alt={preview.display.displayName}
            className="size-9 shrink-0 rounded-lg border border-border-subtle object-contain p-1"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-semibold text-foreground">{preview.display.displayName}</span>
            <span className="text-xs text-muted-foreground tabular-nums">v{preview.version}</span>
            {preview.isUpgrade && (
              <Badge
                variant="secondary"
                className="border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                {t('settings.plugins.upgradeBadge', {
                  version: preview.existingVersion ?? '0.0.0'
                })}
              </Badge>
            )}
            {preview.display.developerName && (
              <span className="truncate text-xs text-muted-foreground">
                <span aria-hidden="true">· </span>
                <span>{preview.display.developerName}</span>
              </span>
            )}
          </div>
          {(preview.display.shortDescription || preview.display.longDescription) && (
            <p className="mt-1 text-xs leading-4 text-muted-foreground">
              {preview.display.shortDescription ?? preview.display.longDescription}
            </p>
          )}
        </div>
      </div>

      {hasStdioServer && <Alert type="warning" showIcon description={t('settings.plugins.stdioCommandWarning')} />}

      {preview.skills.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="text-xs font-semibold text-foreground">
            {t('settings.plugins.skillsSection', { count: preview.skills.length })}
          </div>
          <div className="divide-y divide-border-subtle border-y border-border-subtle">
            {preview.skills.slice(0, 8).map((skill) => (
              <div key={skill.id} className="min-w-0 py-2">
                <div className="truncate text-xs font-medium text-foreground">{skill.name}</div>
                {skill.description && (
                  <div className="mt-0.5 truncate text-xs text-muted-foreground">{skill.description}</div>
                )}
              </div>
            ))}
            {preview.skills.length > 8 && (
              <div className="py-2 text-xs text-muted-foreground">
                {t('settings.plugins.moreItemsCount', { count: preview.skills.length - 8 })}
              </div>
            )}
          </div>
        </div>
      )}

      {preview.mcpServers.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="text-xs font-semibold text-foreground">
            {t('settings.plugins.mcpServersSection', { count: preview.mcpServers.length })}
          </div>
          <div className="divide-y divide-border-subtle border-y border-border-subtle">
            {preview.mcpServers.map((server) => {
              const endpointPreview =
                server.baseUrl?.trim() ||
                (server.command ? [server.command, ...(server.args ?? [])].map(quoteShellToken).join(' ') : '')
              const envPreview = Object.entries(server.env ?? {})
                .map(([key, value]) => `${key}=${value}`)
                .join('\n')
              const headersPreview = Object.entries(server.headers ?? {})
                .map(([key, value]) => `${key}: ${value}`)
                .join('\n')

              return (
                <div key={server.key} className="flex flex-col gap-1.5 py-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <div className="min-w-0 truncate text-xs font-medium text-foreground">{server.name}</div>
                      <Badge
                        variant="secondary"
                        className={cn(
                          'shrink-0 px-1.5 py-px text-xs font-normal',
                          getTransportBadgeClass(server.type)
                        )}>
                        {getTransportLabel(server.type)}
                      </Badge>
                    </div>
                    {endpointPreview && (
                      <div className="mt-0.5 font-mono text-xs wrap-anywhere whitespace-pre-wrap text-muted-foreground select-text">
                        {endpointPreview}
                      </div>
                    )}
                  </div>
                  {envPreview && (
                    <div className="space-y-1 text-xs">
                      <div className="font-medium text-muted-foreground">{t('settings.mcp.env')}</div>
                      <pre className="rounded-md bg-muted p-2 font-mono text-xs break-all whitespace-pre-wrap">
                        {envPreview}
                      </pre>
                    </div>
                  )}
                  {headersPreview && (
                    <div className="space-y-1 text-xs">
                      <div className="font-medium text-muted-foreground">{t('settings.mcp.headers')}</div>
                      <pre className="rounded-md bg-muted p-2 font-mono text-xs break-all whitespace-pre-wrap">
                        {headersPreview}
                      </pre>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {preview.diagnostics.length > 0 && (
        <div className="flex flex-col gap-1 border-t border-border-subtle pt-3">
          <div className="text-xs font-semibold text-muted-foreground">{t('settings.plugins.diagnosticsTitle')}</div>
          {preview.diagnostics.map((diag, index) => (
            <div key={`${diag.code}-${index}`} className="text-xs text-muted-foreground">
              {diag.message}
            </div>
          ))}
        </div>
      )}

      {errorMessage && <Alert type="error" showIcon description={errorMessage} />}
    </>
  )
}

export interface PluginInstallReviewDialogProps {
  readonly open: boolean
  readonly preview: PluginInstallPreview | null
  readonly confirming?: boolean
  readonly errorMessage?: string | null
  readonly onConfirm: () => void
  readonly onCancel: () => void
}

/** Confirmation dialog presenting plugin skills, MCP commands, and diagnostics before confirming an install. */
export function PluginInstallReviewDialog({
  open,
  preview,
  confirming = false,
  errorMessage,
  onConfirm,
  onCancel
}: PluginInstallReviewDialogProps) {
  const { t } = useTranslation()

  return (
    <Dialog
      open={open && Boolean(preview)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !confirming) onCancel()
      }}>
      {preview && (
        <DialogContent
          size="lg"
          className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-y-auto"
          closeLabel={t('common.close')}
          closeOnOverlayClick={!confirming}
          data-testid="plugin-install-review-dialog">
          <PluginInstallReviewHeader preview={preview} />

          <PluginInstallReviewContent preview={preview} errorMessage={errorMessage} />

          <DialogFooter>
            <Button type="button" variant="outline" size="sm" className="h-8" disabled={confirming} onClick={onCancel}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-8"
              disabled={confirming}
              aria-busy={confirming}
              onClick={onConfirm}>
              {confirming
                ? t('settings.plugins.installing')
                : preview.isUpgrade
                  ? t('settings.plugins.confirmUpdate')
                  : t('settings.plugins.confirmInstall')}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  )
}
