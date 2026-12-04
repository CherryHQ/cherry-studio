import { Blocks, FolderOpen, Globe, Package, Server, Sparkles } from 'lucide-react'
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
  Separator,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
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
        filters: [{ name: 'ZIP', extensions: ['zip'] }]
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
      <DialogContent className="max-w-lg">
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
            <Tabs value={sourceTab} onValueChange={handleTabChange}>
              <TabsList className="grid w-full grid-cols-3">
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
                    placeholder={t('settings.plugins.sourceLocalFolderPlaceholder')}
                    value={target}
                    disabled={loading}
                    onChange={(event) => {
                      setTarget(event.target.value)
                      setErrorMessage(null)
                    }}
                  />
                  <Button type="button" variant="outline" disabled={loading} onClick={() => void handlePickFolder()}>
                    {t('settings.plugins.browse')}
                  </Button>
                </div>
              </TabsContent>

              <TabsContent value="zip" className="mt-3 flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    placeholder={t('settings.plugins.sourceZipPlaceholder')}
                    value={target}
                    disabled={loading}
                    onChange={(event) => {
                      setTarget(event.target.value)
                      setErrorMessage(null)
                    }}
                  />
                  <Button type="button" variant="outline" disabled={loading} onClick={() => void handlePickZip()}>
                    {t('settings.plugins.browse')}
                  </Button>
                </div>
              </TabsContent>
            </Tabs>

            {errorMessage && <Alert type="error" showIcon description={errorMessage} />}
          </div>
        ) : (
          <div className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto pr-1">
            <div className="flex items-start gap-3">
              {preview.display.logoDataUrl ? (
                <img
                  src={preview.display.logoDataUrl}
                  alt={preview.display.displayName}
                  className="size-10 shrink-0 rounded-lg border border-border object-contain p-1"
                />
              ) : (
                <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-background-subtle">
                  <Blocks className="size-5 text-muted-foreground" />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium text-foreground">{preview.display.displayName}</span>
                  <Badge variant="secondary">v{preview.version}</Badge>
                  {preview.isUpgrade && (
                    <Badge variant="outline">
                      {t('settings.plugins.upgradeBadge', {
                        version: preview.existingVersion ?? '0.0.0'
                      })}
                    </Badge>
                  )}
                </div>
                {preview.display.developerName && (
                  <div className="text-xs text-muted-foreground">{preview.display.developerName}</div>
                )}
                {(preview.display.shortDescription || preview.display.longDescription) && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {preview.display.shortDescription ?? preview.display.longDescription}
                  </p>
                )}
              </div>
            </div>

            {hasStdioServer && (
              <Alert type="warning" showIcon description={t('settings.plugins.stdioCommandWarning')} />
            )}

            {preview.skills.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Sparkles className="size-3.5 text-muted-foreground" />
                  <span>{t('settings.plugins.skillsSection', { count: preview.skills.length })}</span>
                </div>
                <div className="flex flex-col gap-1.5 rounded-md border border-border p-2.5">
                  {preview.skills.slice(0, 8).map((skill) => (
                    <div key={skill.id} className="min-w-0">
                      <div className="truncate text-xs font-medium text-foreground">{skill.name}</div>
                      {skill.description && (
                        <div className="truncate text-xs text-muted-foreground">{skill.description}</div>
                      )}
                    </div>
                  ))}
                  {preview.skills.length > 8 && (
                    <div className="text-xs text-muted-foreground">
                      {t('settings.plugins.moreItemsCount', { count: preview.skills.length - 8 })}
                    </div>
                  )}
                </div>
              </div>
            )}

            {preview.mcpServers.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Server className="size-3.5 text-muted-foreground" />
                  <span>{t('settings.plugins.mcpServersSection', { count: preview.mcpServers.length })}</span>
                </div>
                <div className="flex flex-col gap-2 rounded-md border border-border p-2.5">
                  {preview.mcpServers.map((server) => (
                    <div key={server.key} className="flex flex-col gap-0.5">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs font-medium text-foreground">{server.name}</span>
                        <Badge variant="outline" className="text-[10px]">
                          {getTransportLabel(server.type)}
                        </Badge>
                      </div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {server.baseUrl ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {preview.diagnostics.length > 0 && (
              <>
                <Separator />
                <div className="flex flex-col gap-1">
                  <div className="text-xs font-medium text-muted-foreground">
                    {t('settings.plugins.diagnosticsTitle')}
                  </div>
                  {preview.diagnostics.map((diag, index) => (
                    <div key={`${diag.code}-${index}`} className="text-xs text-muted-foreground">
                      {diag.message}
                    </div>
                  ))}
                </div>
              </>
            )}

            {errorMessage && <Alert type="error" showIcon description={errorMessage} />}
          </div>
        )}

        <DialogFooter>
          {!preview ? (
            <>
              <Button type="button" variant="outline" disabled={loading} onClick={() => handleOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="button" disabled={loading || !target.trim()} onClick={() => void handlePreview()}>
                {loading ? t('settings.plugins.loadingPreview') : t('settings.plugins.previewInstall')}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" disabled={installing} onClick={handleBackToSource}>
                {t('settings.plugins.back')}
              </Button>
              <Button type="button" variant="outline" disabled={installing} onClick={() => handleOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="button" disabled={installing} onClick={() => void handleConfirm()}>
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
