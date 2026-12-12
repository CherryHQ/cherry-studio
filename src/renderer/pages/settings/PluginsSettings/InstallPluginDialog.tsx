import { FolderOpen, Globe, Package } from 'lucide-react'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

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
  Input,
  ScrollArea,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { PluginCatalogItem, PluginInstallPreview } from '@shared/ipc/schemas/plugin'

type SourceTab = 'url' | 'local_dir' | 'zip'

interface InstallPluginDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onInstalled: (item: PluginCatalogItem) => void
}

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

export function InstallPluginDialog({ open, onOpenChange, onInstalled }: InstallPluginDialogProps) {
  const { t } = useTranslation()
  const [sourceTab, setSourceTab] = useState<SourceTab>('url')
  const [target, setTarget] = useState('')
  const [loading, setLoading] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [preview, setPreview] = useState<PluginInstallPreview | null>(null)

  const cancelActivePreview = useCallback(async (activePreview: PluginInstallPreview | null) => {
    if (!activePreview) return
    await ipcApi.request('plugin.install.cancel', { previewId: activePreview.previewId }).catch(() => {})
  }, [])

  const resetState = useCallback(() => {
    setTarget('')
    setErrorMessage(null)
    setPreview(null)
    setLoading(false)
    setInstalling(false)
  }, [])

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (installing) return
      void cancelActivePreview(preview)
      resetState()
    }
    onOpenChange(nextOpen)
  }

  const handleTabChange = (value: string) => {
    const next = value as SourceTab
    setSourceTab(next)
    setTarget('')
    setErrorMessage(null)
  }

  const handlePickFolder = async () => {
    try {
      const selected = await ipcApi.request('file.select_folder', {})
      if (selected) {
        setTarget(selected)
        setErrorMessage(null)
      }
    } catch {
      // Ignore user cancellation
    }
  }

  const handlePickZip = async () => {
    try {
      const selected = await window.api.file.select({
        filters: [{ name: 'Plugin Archive', extensions: ['zip', 'dxt', 'mcpb'] }]
      })
      const filePath = selected?.[0]?.path
      if (filePath) {
        setTarget(filePath)
        setErrorMessage(null)
      }
    } catch {
      // Ignore user cancellation
    }
  }

  const handlePreview = async () => {
    const trimmed = target.trim()
    if (!trimmed) return
    setLoading(true)
    setErrorMessage(null)
    try {
      const result = await ipcApi.request('plugin.install.preview', {
        kind: sourceTab,
        target: trimmed
      })
      setPreview(result)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : t('settings.plugins.installPreviewFailed'))
    } finally {
      setLoading(false)
    }
  }

  const handleBackToSource = () => {
    const active = preview
    setPreview(null)
    setErrorMessage(null)
    void cancelActivePreview(active)
  }

  const handleConfirm = async () => {
    if (!preview) return
    setInstalling(true)
    setErrorMessage(null)
    try {
      const installed = await ipcApi.request('plugin.install.confirm', { previewId: preview.previewId })
      toast.success({ title: t('settings.plugins.installSuccess', { name: installed.display.displayName }) })
      resetState()
      onOpenChange(false)
      onInstalled(installed)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : t('settings.plugins.installFailed'))
    } finally {
      setInstalling(false)
    }
  }

  const hasStdioServer = Boolean(preview?.mcpServers.some((server) => server.type === 'stdio'))

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent size="lg" closeLabel={t('common.close')} closeOnOverlayClick={!installing}>
        <DialogHeader>
          <DialogTitle>
            {preview ? t('settings.plugins.installReviewTitle') : t('settings.plugins.installDialogTitle')}
          </DialogTitle>
          <DialogDescription>
            {preview ? t('settings.plugins.installReviewDescription') : t('settings.plugins.installDialogDescription')}
          </DialogDescription>
        </DialogHeader>

        {!preview ? (
          <div className="flex flex-col gap-4">
            <Tabs variant="line" value={sourceTab} onValueChange={handleTabChange}>
              <TabsList className="w-full border-b border-border-subtle">
                <TabsTrigger value="url" className="gap-1.5">
                  <Globe className="size-3.5" />
                  <span>{t('settings.plugins.sourceUrl')}</span>
                </TabsTrigger>
                <TabsTrigger value="local_dir" className="gap-1.5">
                  <FolderOpen className="size-3.5" />
                  <span>{t('settings.plugins.sourceLocalFolder')}</span>
                </TabsTrigger>
                <TabsTrigger value="zip" className="gap-1.5">
                  <Package className="size-3.5" />
                  <span>{t('settings.plugins.sourceZip')}</span>
                </TabsTrigger>
              </TabsList>

              <TabsContent value="url" className="mt-3 flex flex-col gap-2">
                <Input
                  className="h-8 text-sm"
                  placeholder={t('settings.plugins.sourceUrlPlaceholder')}
                  value={target}
                  disabled={loading}
                  onChange={(event) => {
                    setTarget(event.target.value)
                    setErrorMessage(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && target.trim() && !loading) {
                      void handlePreview()
                    }
                  }}
                />
                <p className="text-xs text-muted-foreground">{t('settings.plugins.sourceUrlHint')}</p>
              </TabsContent>

              <TabsContent value="local_dir" className="mt-3 flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    className="h-8 text-sm"
                    placeholder={t('settings.plugins.sourceLocalFolderPlaceholder')}
                    value={target}
                    disabled={loading}
                    onChange={(event) => {
                      setTarget(event.target.value)
                      setErrorMessage(null)
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8"
                    disabled={loading}
                    onClick={() => void handlePickFolder()}>
                    {t('settings.plugins.browse')}
                  </Button>
                </div>
              </TabsContent>

              <TabsContent value="zip" className="mt-3 flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    className="h-8 text-sm"
                    placeholder={t('settings.plugins.sourceZipPlaceholder')}
                    value={target}
                    disabled={loading}
                    onChange={(event) => {
                      setTarget(event.target.value)
                      setErrorMessage(null)
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8"
                    disabled={loading}
                    onClick={() => void handlePickZip()}>
                    {t('settings.plugins.browse')}
                  </Button>
                </div>
              </TabsContent>
            </Tabs>

            {errorMessage && <Alert type="error" showIcon description={errorMessage} />}
          </div>
        ) : (
          <ScrollArea className="-mx-1 max-h-[55vh]" contentProps={{ className: 'flex flex-col gap-4 px-1 py-0.5' }}>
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

            {hasStdioServer && (
              <Alert type="warning" showIcon description={t('settings.plugins.stdioCommandWarning')} />
            )}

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
                  {preview.mcpServers.map((server) => (
                    <div key={server.key} className="flex items-center justify-between gap-3 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-foreground">{server.name}</div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                          {server.baseUrl ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')}
                        </div>
                      </div>
                      <Badge
                        variant="secondary"
                        className={cn(
                          'shrink-0 px-1.5 py-px text-[11px] font-normal',
                          getTransportBadgeClass(server.type)
                        )}>
                        {getTransportLabel(server.type)}
                      </Badge>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {preview.diagnostics.length > 0 && (
              <div className="flex flex-col gap-1 border-t border-border-subtle pt-3">
                <div className="text-xs font-semibold text-muted-foreground">
                  {t('settings.plugins.diagnosticsTitle')}
                </div>
                {preview.diagnostics.map((diag, index) => (
                  <div key={`${diag.code}-${index}`} className="text-xs text-muted-foreground">
                    {diag.message}
                  </div>
                ))}
              </div>
            )}

            {errorMessage && <Alert type="error" showIcon description={errorMessage} />}
          </ScrollArea>
        )}

        <DialogFooter>
          {!preview ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8"
                disabled={loading}
                onClick={() => handleOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-8"
                disabled={loading || !target.trim()}
                onClick={() => void handlePreview()}>
                {loading ? t('settings.plugins.loadingPreview') : t('settings.plugins.previewInstall')}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mr-auto h-8"
                disabled={installing}
                onClick={handleBackToSource}>
                {t('common.back')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8"
                disabled={installing}
                onClick={() => handleOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-8"
                disabled={installing}
                onClick={() => void handleConfirm()}>
                {installing
                  ? t('settings.plugins.installing')
                  : preview.isUpgrade
                    ? t('settings.plugins.confirmUpdate')
                    : t('settings.plugins.confirmInstall')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
