import { ExternalLink, FolderOpen, Globe, Package } from 'lucide-react'
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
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
  Dropzone,
  Input,
  ScrollArea,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import { useInvalidateCache } from '@data/hooks/useDataApi'
import { useInvalidateSkills, useSkillInstall } from '@renderer/hooks/useSkills'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { safeValidateMcpConfig } from '@renderer/types/mcp'
import { parseJSON } from '@renderer/utils/json'
import { cn } from '@renderer/utils/style'
import type { PluginCatalogItem, PluginInstallPreview } from '@shared/ipc/schemas/plugin'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'
import { parseSkillSourceUrl } from '@shared/utils/skillMarketplace'

export type InstallExtensionSourceTab = 'url' | 'local_dir' | 'zip'
export type InstallExtensionScope = 'all' | 'skill'

export interface InstallExtensionDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly scope?: InstallExtensionScope
  readonly initialTab?: InstallExtensionSourceTab
  readonly initialFile?: File | null
  readonly initialTarget?: string
  readonly onInstalled?: (installedPlugin?: PluginCatalogItem) => void
  readonly onHandoffMcpJson?: (jsonContent: string) => void
  readonly onOpenSkillRegistries?: () => void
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

export function InstallExtensionDialog({
  open,
  onOpenChange,
  scope = 'all',
  initialTab = 'url',
  initialFile = null,
  initialTarget = '',
  onInstalled,
  onHandoffMcpJson,
  onOpenSkillRegistries
}: InstallExtensionDialogProps) {
  const isSkillScope = scope === 'skill'
  const { t } = useTranslation()
  const invalidateCache = useInvalidateCache()
  const invalidateSkills = useInvalidateSkills()
  const { install: installRegistrySkill } = useSkillInstall()

  const [sourceTab, setSourceTab] = useState<InstallExtensionSourceTab>(initialTab)
  const [target, setTarget] = useState(initialTarget)
  const [selectedArchive, setSelectedArchive] = useState<File | null>(null)
  const [loading, setLoading] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [preview, setPreview] = useState<PluginInstallPreview | null>(null)
  const previewRef = useRef<PluginInstallPreview | null>(null)
  previewRef.current = preview

  const parsedSkillUrl = useMemo(
    () => (sourceTab === 'url' && target.trim() ? parseSkillSourceUrl(target.trim()) : null),
    [sourceTab, target]
  )

  const cancelActivePreview = useCallback(async (activePreview: PluginInstallPreview | null) => {
    if (!activePreview) return
    await ipcApi.request('plugin.install.cancel', { previewId: activePreview.previewId }).catch(() => {})
  }, [])

  const resetState = useCallback(() => {
    setTarget('')
    setSelectedArchive(null)
    setErrorMessage(null)
    setPreview(null)
    setLoading(false)
    setInstalling(false)
  }, [])

  const tryHandoffJsonContent = useCallback(
    (content: string): boolean => {
      const parsedJson = parseJSON(content)
      const validated = parsedJson ? safeValidateMcpConfig(parsedJson) : { error: new Error('invalid') }
      if (!validated.error && onHandoffMcpJson) {
        void cancelActivePreview(previewRef.current)
        resetState()
        onOpenChange(false)
        onHandoffMcpJson(content)
        return true
      }
      return false
    },
    [cancelActivePreview, onHandoffMcpJson, onOpenChange, resetState]
  )

  const previewArchiveFile = useCallback(
    async (file: File) => {
      const lowerName = file.name.toLowerCase()
      if (lowerName.endsWith('.json') && !isSkillScope) {
        try {
          const text = await file.text()
          if (tryHandoffJsonContent(text)) return
          setErrorMessage(t('settings.mcp.addServer.importFrom.invalid'))
        } catch (error) {
          setErrorMessage(error instanceof Error ? error.message : t('settings.mcp.addServer.importFrom.invalid'))
        }
        return
      }

      const archivePattern = isSkillScope ? /\.zip$/i : /\.(zip|dxt|mcpb)$/i
      if (!archivePattern.test(lowerName)) {
        const nativePath = window.api?.file?.getPathForFile?.(file)
        if (nativePath) {
          try {
            const meta = await ipcApi.request(
              'file.get_metadata',
              createFilePathHandle(AbsoluteFilePathSchema.parse(nativePath))
            )
            if (meta?.kind === 'directory') {
              setSourceTab('local_dir')
              setTarget(nativePath)
              setSelectedArchive(null)
              setErrorMessage(null)
              setLoading(true)
              try {
                const result = await ipcApi.request('plugin.install.preview', {
                  kind: 'local_dir',
                  target: nativePath
                })
                setPreview(result)
              } catch (error) {
                setErrorMessage(error instanceof Error ? error.message : t('settings.plugins.installPreviewFailed'))
              } finally {
                setLoading(false)
              }
              return
            }
          } catch {
            // Fall through to unsupported format message
          }
        }
        setErrorMessage(
          isSkillScope ? t('extensions.install.skill.unsupported_file') : t('extensions.install.unsupported_file')
        )
        return
      }

      setSourceTab('zip')
      setSelectedArchive(file)
      setTarget(file.name)
      setErrorMessage(null)
      setLoading(true)
      try {
        const buffer = await file.arrayBuffer()
        const result = await ipcApi.request('plugin.install.preview_archive', {
          buffer,
          fileName: file.name
        })
        setPreview(result)
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : t('settings.plugins.installPreviewFailed'))
      } finally {
        setLoading(false)
      }
    },
    [isSkillScope, t, tryHandoffJsonContent]
  )

  const initOnOpen = useEffectEvent((file: File | null, tab: InstallExtensionSourceTab, initial: string) => {
    setSourceTab(file ? 'zip' : tab)
    setTarget(initial)
    setErrorMessage(null)
    setPreview(null)
    setSelectedArchive(file)
    if (file) {
      void previewArchiveFile(file)
    }
  })

  useEffect(() => {
    if (!open) return
    initOnOpen(initialFile, initialTab, initialTarget)
  }, [open, initialTab, initialTarget, initialFile])

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (installing || loading) return
      void cancelActivePreview(preview)
      resetState()
    }
    onOpenChange(nextOpen)
  }

  const handleTabChange = (value: string) => {
    const next = value as InstallExtensionSourceTab
    setSourceTab(next)
    setTarget('')
    setSelectedArchive(null)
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

  const handlePickFile = async () => {
    try {
      const selected = await window.api.file.select({
        filters: [
          {
            name: isSkillScope ? t('settings.plugins.sourceZip') : t('extensions.install.source_file'),
            extensions: isSkillScope ? ['zip'] : ['zip', 'dxt', 'mcpb', 'json']
          }
        ]
      })
      const filePath = selected?.[0]?.path
      if (!filePath) return
      if (filePath.toLowerCase().endsWith('.json') && !isSkillScope) {
        try {
          const content = await ipcApi.request('file.read_text', { path: AbsoluteFilePathSchema.parse(filePath) })
          if (tryHandoffJsonContent(content)) return
          setErrorMessage(t('settings.mcp.addServer.importFrom.invalid'))
        } catch (error) {
          setErrorMessage(error instanceof Error ? error.message : t('settings.mcp.addServer.importFrom.invalid'))
        }
        return
      }
      setSelectedArchive(null)
      setTarget(filePath)
      setErrorMessage(null)
    } catch {
      // Ignore user cancellation
    }
  }

  const handlePrimarySubmit = async () => {
    const trimmed = target.trim()
    if (sourceTab === 'zip' && selectedArchive && !preview) {
      await previewArchiveFile(selectedArchive)
      return
    }
    if (!trimmed) return

    if (sourceTab === 'zip' && trimmed.toLowerCase().endsWith('.json')) {
      if (isSkillScope) {
        setErrorMessage(t('extensions.install.skill.unsupported_file'))
        return
      }
      setLoading(true)
      setErrorMessage(null)
      try {
        const content = await ipcApi.request('file.read_text', { path: AbsoluteFilePathSchema.parse(trimmed) })
        if (tryHandoffJsonContent(content)) return
        setErrorMessage(t('settings.mcp.addServer.importFrom.invalid'))
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : t('settings.mcp.addServer.importFrom.invalid'))
      } finally {
        setLoading(false)
      }
      return
    }

    if (sourceTab === 'url' && parsedSkillUrl) {
      setInstalling(true)
      setErrorMessage(null)
      try {
        const result = await installRegistrySkill(parsedSkillUrl.installSource)
        if (!result.skill) {
          setErrorMessage(result.error || t('settings.skills.installFailed', { name: parsedSkillUrl.sourceRegistry }))
          return
        }
        toast.success({ title: t('settings.skills.installSuccess', { name: result.skill.name }) })
        resetState()
        onOpenChange(false)
        onInstalled?.()
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : t('settings.plugins.installFailed'))
      } finally {
        setInstalling(false)
      }
      return
    }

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
      await Promise.allSettled([
        invalidateCache('/mcp-servers'),
        installed.skills.length > 0 ? invalidateSkills() : Promise.resolve()
      ])
      toast.success({ title: t('settings.plugins.installSuccess', { name: installed.display.displayName }) })
      resetState()
      onOpenChange(false)
      onInstalled?.(installed)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : t('settings.plugins.installFailed'))
    } finally {
      setInstalling(false)
    }
  }

  const hasStdioServer = Boolean(preview?.mcpServers.some((server) => server.type === 'stdio'))
  const canSubmitSource = Boolean(target.trim()) || (sourceTab === 'zip' && Boolean(selectedArchive))

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="lg"
        closeLabel={t('common.close')}
        closeOnOverlayClick={!installing && !loading}
        data-testid="install-extension-dialog">
        <DialogHeader>
          <DialogTitle>
            {preview
              ? t('settings.plugins.installReviewTitle')
              : isSkillScope
                ? t('extensions.install.skill.title')
                : t('extensions.install.title')}
          </DialogTitle>
          <DialogDescription>
            {preview
              ? t('settings.plugins.installReviewDescription')
              : isSkillScope
                ? t('extensions.install.skill.description')
                : t('extensions.install.description')}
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
                  <span>{isSkillScope ? t('settings.plugins.sourceZip') : t('extensions.install.source_file')}</span>
                </TabsTrigger>
              </TabsList>

              <TabsContent value="url" className="mt-3 flex flex-col gap-2">
                <Input
                  aria-label={t('settings.plugins.sourceUrl')}
                  className="h-8 text-sm"
                  placeholder={t('extensions.install.url_placeholder')}
                  value={target}
                  disabled={loading || installing}
                  onChange={(event) => {
                    setTarget(event.target.value)
                    setErrorMessage(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && canSubmitSource && !loading && !installing) {
                      void handlePrimarySubmit()
                    }
                  }}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">
                    {parsedSkillUrl
                      ? t('extensions.install.detected_skill_url', { source: parsedSkillUrl.sourceRegistry })
                      : t('extensions.install.url_hint')}
                  </p>
                  {onOpenSkillRegistries && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-8 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        handleOpenChange(false)
                        onOpenSkillRegistries()
                      }}>
                      <span>{t('extensions.install.browse_skill_registries')}</span>
                      <ExternalLink className="size-3" />
                    </Button>
                  )}
                </div>
              </TabsContent>

              <TabsContent value="local_dir" className="mt-3 flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    aria-label={t('settings.plugins.sourceLocalFolder')}
                    className="h-8 text-sm"
                    placeholder={
                      isSkillScope
                        ? t('extensions.install.skill.local_folder_placeholder')
                        : t('settings.plugins.sourceLocalFolderPlaceholder')
                    }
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

              <TabsContent value="zip" className="mt-3 flex flex-col gap-3">
                <Dropzone
                  accept={
                    isSkillScope
                      ? { 'application/zip': ['.zip'] }
                      : {
                          'application/zip': ['.zip'],
                          'application/octet-stream': ['.dxt', '.mcpb'],
                          'application/json': ['.json']
                        }
                  }
                  maxFiles={1}
                  src={selectedArchive ? [selectedArchive] : undefined}
                  onDrop={(files) => {
                    const dropped = files[0]
                    if (dropped) void previewArchiveFile(dropped)
                  }}
                  onError={() => {
                    setErrorMessage(
                      isSkillScope
                        ? t('extensions.install.skill.unsupported_file')
                        : t('extensions.install.unsupported_file')
                    )
                  }}>
                  <div className="flex flex-col items-center gap-1 text-center text-xs text-muted-foreground">
                    <Package className="size-5 text-muted-foreground" />
                    <span className="font-medium text-foreground">
                      {selectedArchive?.name ??
                        (isSkillScope
                          ? t('extensions.install.skill.dropzone_label')
                          : t('extensions.install.dropzone_label'))}
                    </span>
                    <span>
                      {isSkillScope
                        ? t('extensions.install.skill.dropzone_hint')
                        : t('extensions.install.dropzone_hint')}
                    </span>
                  </div>
                </Dropzone>
                <div className="flex items-center gap-2">
                  <Input
                    aria-label={isSkillScope ? t('settings.plugins.sourceZip') : t('extensions.install.source_file')}
                    className="h-8 text-sm"
                    placeholder={
                      isSkillScope
                        ? t('settings.plugins.sourceZipPlaceholder')
                        : t('extensions.install.file_placeholder')
                    }
                    value={target}
                    disabled={loading}
                    onChange={(event) => {
                      setSelectedArchive(null)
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
                    onClick={() => void handlePickFile()}>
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
                        <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                          {server.baseUrl ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')}
                        </div>
                      </div>
                      <Badge
                        variant="secondary"
                        className={cn(
                          'shrink-0 px-1.5 py-px text-xs font-normal',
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
                disabled={loading || installing}
                onClick={() => handleOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-8"
                disabled={loading || installing || !canSubmitSource}
                onClick={() => void handlePrimarySubmit()}>
                {installing
                  ? t('settings.plugins.installing')
                  : loading
                    ? t('settings.plugins.loadingPreview')
                    : parsedSkillUrl
                      ? t('settings.skills.install')
                      : t('settings.plugins.previewInstall')}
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
