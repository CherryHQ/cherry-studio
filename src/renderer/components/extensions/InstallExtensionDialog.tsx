import { ExternalLink, FolderOpen, Globe, Package } from 'lucide-react'
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dropzone,
  Input,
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
import type { PluginCatalogItem, PluginInstallPreview } from '@shared/ipc/schemas/plugin'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'
import { parseSkillSourceUrl } from '@shared/utils/skillMarketplace'

import { PluginInstallReviewContent } from './PluginInstallReviewDialog'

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

function releasePreview(previewId: string) {
  void ipcApi.request('plugin.install.cancel', { previewId }).catch(() => {})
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
  const requestGenerationRef = useRef(0)
  const inFlightPreviewIdRef = useRef<string | null>(null)
  const mountedRef = useRef(true)
  const openRef = useRef(open)
  const canAcceptDropRef = useRef(false)
  openRef.current = open
  canAcceptDropRef.current = open && !loading && !installing && sourceTab === 'zip'

  const parsedSkillUrl = useMemo(
    () => (sourceTab === 'url' && target.trim() ? parseSkillSourceUrl(target.trim()) : null),
    [sourceTab, target]
  )

  const isCurrent = useCallback(
    (generation: number) => generation === requestGenerationRef.current && mountedRef.current && openRef.current,
    []
  )

  const cancelPendingOrActivePreview = useCallback(() => {
    requestGenerationRef.current++
    const pendingId = inFlightPreviewIdRef.current
    const active = previewRef.current
    inFlightPreviewIdRef.current = null
    previewRef.current = null
    if (pendingId) releasePreview(pendingId)
    if (active) releasePreview(active.previewId)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelPendingOrActivePreview()
    }
  }, [cancelPendingOrActivePreview])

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
        cancelPendingOrActivePreview()
        resetState()
        onOpenChange(false)
        onHandoffMcpJson(content)
        return true
      }
      return false
    },
    [cancelPendingOrActivePreview, onHandoffMcpJson, onOpenChange, resetState]
  )

  const inspect = useCallback(
    async (
      load: (current: () => boolean, begin: () => string) => Promise<PluginInstallPreview | void>,
      fallback = t('settings.plugins.installPreviewFailed')
    ) => {
      if (!mountedRef.current || !openRef.current) return
      cancelPendingOrActivePreview()
      const generation = requestGenerationRef.current
      const current = () => isCurrent(generation)
      const begin = () => {
        const previewId = crypto.randomUUID()
        inFlightPreviewIdRef.current = previewId
        return previewId
      }
      setLoading(true)
      setErrorMessage(null)
      try {
        const result = await load(current, begin)
        if (!result) return
        if (!current()) {
          releasePreview(result.previewId)
          return
        }
        previewRef.current = result
        setPreview(result)
      } catch (error) {
        if (current()) setErrorMessage(error instanceof Error ? error.message : fallback)
      } finally {
        if (current()) {
          inFlightPreviewIdRef.current = null
          setLoading(false)
        }
      }
    },
    [cancelPendingOrActivePreview, isCurrent, t]
  )

  const inspectJson = useCallback(
    (read: () => Promise<string>) =>
      inspect(async (current) => {
        const content = await read()
        if (!current() || tryHandoffJsonContent(content)) return
        setErrorMessage(t('settings.mcp.addServer.importFrom.invalid'))
      }, t('settings.mcp.addServer.importFrom.invalid')),
    [inspect, t, tryHandoffJsonContent]
  )

  const previewArchiveFile = useCallback(
    async (file: File) => {
      const lowerName = file.name.toLowerCase()
      if (lowerName.endsWith('.json') && !isSkillScope) {
        return inspectJson(() => file.text())
      }

      const archivePattern = isSkillScope ? /\.zip$/i : /\.(zip|dxt|mcpb)$/i
      return inspect(async (current, begin) => {
        if (!archivePattern.test(lowerName)) {
          const nativePath = window.api?.file?.getPathForFile?.(file)
          if (nativePath) {
            const meta = await ipcApi
              .request('file.get_metadata', createFilePathHandle(AbsoluteFilePathSchema.parse(nativePath)))
              .catch(() => null)
            if (!current()) return
            if (meta?.kind === 'directory') {
              setSourceTab('local_dir')
              setTarget(nativePath)
              setSelectedArchive(null)
              return ipcApi.request('plugin.install.preview', {
                previewId: begin(),
                source: { kind: 'local_dir', target: nativePath }
              })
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
        const buffer = await file.arrayBuffer()
        if (!current()) return
        return ipcApi.request('plugin.install.preview_archive', {
          previewId: begin(),
          buffer,
          fileName: file.name
        })
      })
    },
    [inspect, inspectJson, isSkillScope, t]
  )

  const initOnOpen = useEffectEvent((file: File | null, tab: InstallExtensionSourceTab, initial: string) => {
    cancelPendingOrActivePreview()
    setLoading(false)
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
    if (!open) {
      cancelPendingOrActivePreview()
      resetState()
      return
    }
    initOnOpen(initialFile, initialTab, initialTarget)
  }, [open, initialTab, initialTarget, initialFile, cancelPendingOrActivePreview, resetState])

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (installing) return
      cancelPendingOrActivePreview()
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
    const generation = requestGenerationRef.current
    try {
      const selected = await ipcApi.request('file.select_folder', {})
      if (isCurrent(generation) && selected) {
        setTarget(selected)
        setErrorMessage(null)
      }
    } catch {
      // Ignore user cancellation
    }
  }

  const handlePickFile = async () => {
    const generation = requestGenerationRef.current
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
      if (!isCurrent(generation) || !filePath) return
      if (filePath.toLowerCase().endsWith('.json') && !isSkillScope) {
        await inspectJson(() => ipcApi.request('file.read_text', { path: AbsoluteFilePathSchema.parse(filePath) }))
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
      await inspectJson(() => ipcApi.request('file.read_text', { path: AbsoluteFilePathSchema.parse(trimmed) }))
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

    await inspect((_, begin) =>
      ipcApi.request('plugin.install.preview', {
        previewId: begin(),
        source: { kind: sourceTab, target: trimmed }
      })
    )
  }

  const handleBackToSource = () => {
    cancelPendingOrActivePreview()
    setPreview(null)
    setErrorMessage(null)
  }

  const handleConfirm = async () => {
    if (!preview) return
    setInstalling(true)
    setErrorMessage(null)
    try {
      const installed = await ipcApi.request('plugin.install.confirm', { previewId: preview.previewId })
      previewRef.current = null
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

  const canSubmitSource = Boolean(target.trim()) || (sourceTab === 'zip' && Boolean(selectedArchive))

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="lg"
        closeLabel={t('common.close')}
        closeOnOverlayClick={!installing}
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
                <TabsTrigger disabled={loading || installing} value="url" className="gap-1.5">
                  <Globe className="size-3.5" />
                  <span>{t('settings.plugins.sourceUrl')}</span>
                </TabsTrigger>
                <TabsTrigger disabled={loading || installing} value="local_dir" className="gap-1.5">
                  <FolderOpen className="size-3.5" />
                  <span>{t('settings.plugins.sourceLocalFolder')}</span>
                </TabsTrigger>
                <TabsTrigger disabled={loading || installing} value="zip" className="gap-1.5">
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
                      disabled={installing}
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
                  disabled={loading || installing}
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
                    if (!canAcceptDropRef.current) return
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
          <PluginInstallReviewContent preview={preview} errorMessage={errorMessage} />
        )}

        <DialogFooter>
          {!preview ? (
            <>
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
