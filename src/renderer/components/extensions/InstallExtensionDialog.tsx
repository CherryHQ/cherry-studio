import { BadgeCheck, ExternalLink, FolderOpen, Globe, Package, XCircle } from 'lucide-react'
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
import { formatZodError } from '@renderer/utils/error'
import { cn } from '@renderer/utils/style'
import type { PluginCatalogItem, PluginInstallPreview } from '@shared/ipc/schemas/plugin'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'
import { isStandaloneSkillWrapperPlugin } from '@shared/utils/pluginClassification'
import { parseSkillSourceUrl } from '@shared/utils/skillMarketplace'

import { OfficialPluginInstaller } from './OfficialPluginInstaller'
import { PluginInstallReviewBody, PluginInstallReviewHeader } from './PluginInstallReviewDialog'

const reviewHeaderClassName = 'pr-0 sm:mb-0.5 sm:pr-[var(--dialog-close-space,0px)] [@media(max-height:320px)]:pr-0'
const reviewButtonClassName = 'h-auto min-h-7 px-1 py-1 sm:h-8 sm:px-2.5 sm:py-0'

export type InstallExtensionSourceTab = 'url' | 'local_dir' | 'zip'
export type InstallExtensionScope = 'all' | 'skill'

type PreviewSource =
  | { readonly kind: 'archive'; readonly file: File }
  | { readonly kind: 'target'; readonly sourceTab: InstallExtensionSourceTab; readonly target: string }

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

async function requestArchivePreview(file: File) {
  return ipcApi.request('plugin.install.preview_archive', { buffer: await file.arrayBuffer(), fileName: file.name })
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

  const [sourceTab, setSourceTab] = useState<InstallExtensionSourceTab | 'official'>(initialTab)
  const [target, setTarget] = useState(initialTarget)
  const [selectedArchive, setSelectedArchive] = useState<File | null>(null)
  const [loading, setLoading] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [review, setReview] = useState<{ preview: PluginInstallPreview; source: PreviewSource } | null>(null)
  const preview = review?.preview ?? null
  const [previewInvalidated, setPreviewInvalidated] = useState(false)
  const previewRequestSeqRef = useRef(0)
  const isMissingRequiredSkills = isSkillScope && preview?.skills.length === 0
  const previewRef = useRef<PluginInstallPreview | null>(null)
  previewRef.current = preview

  const reviewViewportRef = useRef<HTMLDivElement>(null)
  const bindReviewContent = useCallback((content: HTMLDivElement | null) => {
    reviewViewportRef.current = content?.closest<HTMLDivElement>('[data-slot="scroll-area-viewport"]') ?? null
  }, [])
  const [errorRevision, setErrorRevision] = useState(0)

  const reportError = useCallback((message: string) => {
    setErrorMessage(message)
    setErrorRevision((n) => n + 1)
  }, [])

  useEffect(() => {
    const viewport = reviewViewportRef.current
    if (!viewport) return
    viewport.scrollTop = 0
    if (previewInvalidated && document.activeElement === document.body) viewport.focus({ preventScroll: true })
  }, [preview?.previewId, errorRevision, previewInvalidated])

  const parsedSkillUrl = useMemo(
    () => (sourceTab === 'url' && target.trim() ? parseSkillSourceUrl(target.trim()) : null),
    [sourceTab, target]
  )

  const cancelActivePreview = useCallback(async (activePreview: PluginInstallPreview | null) => {
    if (!activePreview) return
    await ipcApi.request('plugin.install.cancel', { previewId: activePreview.previewId }).catch(() => {})
  }, [])

  const invalidatePreviewRequests = useCallback(() => {
    previewRequestSeqRef.current++
  }, [])

  const clearReview = useCallback(() => {
    invalidatePreviewRequests()
    setReview(null)
    setPreviewInvalidated(false)
    setLoading(false)
    setErrorMessage(null)
  }, [invalidatePreviewRequests])

  const resetState = useCallback(() => {
    setSourceTab('url')
    setTarget('')
    setSelectedArchive(null)
    clearReview()
    setInstalling(false)
  }, [clearReview])

  const tryHandoffJsonContent = useCallback(
    (content: string): string | null => {
      const invalidMessage = t('settings.mcp.addServer.importFrom.invalid')
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(content.trim())
      } catch {
        return invalidMessage
      }

      const validated = safeValidateMcpConfig(parsedJson)
      if (validated.error) return formatZodError(validated.error)
      if (!onHandoffMcpJson) return invalidMessage

      void cancelActivePreview(previewRef.current)
      resetState()
      onOpenChange(false)
      onHandoffMcpJson(content)
      return null
    },
    [cancelActivePreview, onHandoffMcpJson, onOpenChange, resetState, t]
  )

  const requestPreview = useCallback(
    async (source: PreviewSource, retryButton?: HTMLButtonElement) => {
      const requestId = ++previewRequestSeqRef.current
      setLoading(true)
      if (!retryButton) setErrorMessage(null)
      try {
        const result =
          source.kind === 'archive'
            ? await requestArchivePreview(source.file)
            : await ipcApi.request('plugin.install.preview', { kind: source.sourceTab, target: source.target })
        if (requestId !== previewRequestSeqRef.current) {
          void cancelActivePreview(result)
          return
        }
        if (retryButton && document.activeElement === retryButton) {
          reviewViewportRef.current?.focus({ preventScroll: true })
        }
        setReview({ preview: result, source })
        setPreviewInvalidated(false)
        setErrorMessage(null)
      } catch (error) {
        if (requestId === previewRequestSeqRef.current) {
          reportError(error instanceof Error ? error.message : t('settings.plugins.installPreviewFailed'))
        }
      } finally {
        if (requestId === previewRequestSeqRef.current) setLoading(false)
      }
    },
    [cancelActivePreview, reportError, t]
  )

  const previewArchiveFile = useCallback(
    async (file: File) => {
      const lowerName = file.name.toLowerCase()
      if (lowerName.endsWith('.json') && !isSkillScope) {
        try {
          const text = await file.text()
          const handoffError = tryHandoffJsonContent(text)
          if (handoffError) setErrorMessage(handoffError)
        } catch (error) {
          setErrorMessage(error instanceof Error ? error.message : t('settings.mcp.addServer.importFrom.invalid'))
        }
        return
      }

      const archivePattern = isSkillScope ? /\.zip$/i : /\.(zip|dxt|mcpb)$/i
      if (!archivePattern.test(lowerName)) {
        const nativePath = window.api?.file?.getPathForFile?.(file)
        if (nativePath) {
          const requestId = ++previewRequestSeqRef.current
          setLoading(true)
          try {
            const meta = await ipcApi.request(
              'file.get_metadata',
              createFilePathHandle(AbsoluteFilePathSchema.parse(nativePath))
            )
            if (requestId !== previewRequestSeqRef.current) return
            if (meta?.kind === 'directory') {
              setSourceTab('local_dir')
              setTarget(nativePath)
              setSelectedArchive(null)
              return requestPreview({ kind: 'target', sourceTab: 'local_dir', target: nativePath })
            }
          } catch {
            // Fall through to unsupported format message
          }
          if (requestId !== previewRequestSeqRef.current) return
          setLoading(false)
        }
        setErrorMessage(
          isSkillScope ? t('extensions.install.skill.unsupported_file') : t('extensions.install.unsupported_file')
        )
        return
      }

      setSourceTab('zip')
      setSelectedArchive(file)
      setTarget(file.name)
      return requestPreview({ kind: 'archive', file })
    },
    [isSkillScope, requestPreview, t, tryHandoffJsonContent]
  )

  const initOnOpen = useEffectEvent((file: File | null, tab: InstallExtensionSourceTab, initial: string) => {
    setSourceTab(file ? 'zip' : tab)
    setTarget(initial)
    clearReview()
    setSelectedArchive(file)
    if (file) {
      void previewArchiveFile(file)
    }
  })

  useEffect(() => {
    if (!open) return
    initOnOpen(initialFile, initialTab, initialTarget)
    return invalidatePreviewRequests
  }, [open, initialTab, initialTarget, initialFile, invalidatePreviewRequests])

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (installing || loading) return
      void cancelActivePreview(preview)
      resetState()
    }
    onOpenChange(nextOpen)
  }

  const handleTabChange = (value: string) => {
    if (loading || installing) return
    const next = value as typeof sourceTab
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
          const handoffError = tryHandoffJsonContent(content)
          if (handoffError) setErrorMessage(handoffError)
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
    if (sourceTab === 'official') return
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
        const handoffError = tryHandoffJsonContent(content)
        if (handoffError) setErrorMessage(handoffError)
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

    await requestPreview({ kind: 'target', sourceTab, target: trimmed })
  }

  const handleBackToSource = () => {
    void cancelActivePreview(preview)
    clearReview()
  }

  const handleRePreview = (button: HTMLButtonElement) => {
    if (!review || loading || installing) return
    setPreviewInvalidated(true)
    void cancelActivePreview(review.preview)
    return requestPreview(review.source, button)
  }

  const handleConfirm = async () => {
    if (!preview || isMissingRequiredSkills || previewInvalidated || loading || installing) return
    setInstalling(true)
    setErrorMessage(null)
    try {
      const installed = await ipcApi.request('plugin.install.confirm', {
        previewId: preview.previewId,
        ...(isSkillScope && { requireSkills: true })
      })
      await Promise.allSettled([
        invalidateCache('/mcp-servers'),
        installed.skills.length > 0 ? invalidateSkills() : Promise.resolve()
      ])
      toast.success({ title: t('settings.plugins.installSuccess', { name: installed.display.displayName }) })
      resetState()
      onOpenChange(false)
      onInstalled?.(installed)
    } catch (error) {
      setPreviewInvalidated(true)
      reportError(error instanceof Error ? error.message : t('settings.plugins.installFailed'))
    } finally {
      setInstalling(false)
    }
  }

  const official = !isSkillScope && sourceTab === 'official'
  const canSubmitSource = Boolean(target.trim()) || (sourceTab === 'zip' && Boolean(selectedArchive))

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="lg"
        className={cn(
          'flex max-h-[calc(100dvh-2rem)] flex-col sm:gap-4 sm:p-5',
          preview ? 'gap-2 p-2.5' : 'gap-3 p-3',
          preview &&
            errorMessage &&
            'max-sm:[@media(max-height:320px)]:max-h-[calc(100dvh-0.5rem)] max-sm:[@media(max-height:320px)]:py-2'
        )}
        closeLabel={t('common.close')}
        closeOnOverlayClick={!installing && !loading}
        data-testid="install-extension-dialog">
        {!preview ? (
          <ScrollArea className="-m-1 mr-6 min-h-0" contentProps={{ className: 'flex flex-col gap-4 p-1 pr-3' }}>
            <DialogHeader>
              <DialogTitle>
                {isSkillScope ? t('extensions.install.skill.title') : t('extensions.install.title')}
              </DialogTitle>
              <DialogDescription>
                {isSkillScope
                  ? t('extensions.install.skill.description')
                  : official
                    ? t('extensions.install.official.hint')
                    : t('extensions.install.description')}
              </DialogDescription>
            </DialogHeader>
            <Tabs variant="line" value={sourceTab} onValueChange={handleTabChange}>
              <TabsList className="w-full flex-wrap border-b border-border-subtle">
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
                {!isSkillScope && (
                  <TabsTrigger disabled={loading || installing} value="official" className="gap-1.5">
                    <BadgeCheck className="size-3.5" />
                    <span>{t('extensions.install.official.title')}</span>
                  </TabsTrigger>
                )}
              </TabsList>
              {official && open && (
                <TabsContent value="official" className="mt-3">
                  <OfficialPluginInstaller
                    installing={installing}
                    setInstalling={setInstalling}
                    onCancel={() => handleOpenChange(false)}
                    onInstalled={() => {
                      resetState()
                      onOpenChange(false)
                      onInstalled?.()
                    }}
                  />
                </TabsContent>
              )}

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
                  <p className="min-w-0 text-xs text-muted-foreground">
                    {parsedSkillUrl
                      ? t('extensions.install.detected_skill_url', { source: parsedSkillUrl.sourceRegistry })
                      : t('extensions.install.url_hint')}
                  </p>
                  {onOpenSkillRegistries && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-auto min-h-8 max-w-full min-w-0 shrink justify-start px-1.5 py-1 text-start text-xs wrap-anywhere whitespace-normal text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        handleOpenChange(false)
                        onOpenSkillRegistries()
                      }}>
                      <span className="min-w-0">{t('extensions.install.browse_skill_registries')}</span>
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

            {errorMessage && (
              <Alert type="error" showIcon className="wrap-anywhere whitespace-pre-line" description={errorMessage} />
            )}
          </ScrollArea>
        ) : (
          <ScrollArea
            key="review"
            viewportProps={{
              tabIndex: 0,
              role: 'region',
              'aria-label': isMissingRequiredSkills
                ? t('settings.skills.title')
                : isStandaloneSkillWrapperPlugin({ ...preview, id: preview.pluginId, builtin: false })
                  ? t('extensions.install.skill.review_title')
                  : t('settings.plugins.installReviewTitle'),
              className: 'rounded-sm'
            }}
            className="-m-1 mr-7 min-h-0 sm:my-0 sm:mr-0 sm:max-h-[55vh] [@media(max-height:320px)]:mr-7"
            contentProps={{
              ref: bindReviewContent,
              className: 'flex flex-col gap-3 p-1 pr-4 sm:gap-4 sm:pt-0 sm:pb-0.5'
            }}>
            {errorMessage && (
              <Alert
                type="error"
                showIcon={false}
                data-testid="install-review-error"
                className="px-1.5 py-1 sm:mr-[var(--dialog-close-space,0px)] sm:w-auto sm:px-3 sm:py-2.5 [@media(max-height:320px)]:mr-0 [@media(max-height:320px)]:py-1 max-sm:[@media(max-height:320px)]:-mt-1 max-sm:[@media(max-height:320px)]:pt-0">
                <div className="flex min-w-0 flex-col-reverse gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-3 max-sm:[@media(max-height:320px)]:gap-0">
                  <p className="min-w-0 flex-1 text-[11px] leading-3.5 wrap-anywhere whitespace-pre-line sm:text-xs sm:leading-5">
                    {errorMessage}
                  </p>
                  <div className="flex items-center gap-1 sm:contents">
                    <XCircle aria-hidden className="size-3.5 shrink-0 sm:order-first sm:mt-0.5 sm:size-4" />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-5 min-w-0 shrink px-1 text-[11px] leading-4 wrap-anywhere whitespace-normal sm:shrink-0 sm:px-2 sm:text-xs"
                      aria-busy={loading || undefined}
                      aria-disabled={loading || undefined}
                      onClick={(event) => void handleRePreview(event.currentTarget)}>
                      {loading ? t('settings.plugins.loadingPreview') : t('extensions.install.repreview')}
                    </Button>
                  </div>
                </div>
              </Alert>
            )}
            {isMissingRequiredSkills ? (
              <DialogHeader className={reviewHeaderClassName}>
                <DialogTitle>{t('settings.skills.title')}</DialogTitle>
                <DialogDescription role="alert" className="text-destructive">
                  {preview.mcpServers.length > 0
                    ? t('extensions.install.skill.no_skills_mcp_only')
                    : t('extensions.install.skill.no_skills')}
                </DialogDescription>
              </DialogHeader>
            ) : (
              <PluginInstallReviewHeader preview={preview} className={reviewHeaderClassName} />
            )}

            <PluginInstallReviewBody preview={preview} />
          </ScrollArea>
        )}

        {!official && (
          <DialogFooter
            className={cn(
              preview && 'gap-1 sm:gap-2 [&>button:not([aria-label])]:min-w-0 sm:[&>button:not([aria-label])]:min-w-16'
            )}>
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
                  className={cn('mr-auto', reviewButtonClassName)}
                  disabled={installing || loading}
                  onClick={handleBackToSource}>
                  {t('common.back')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={reviewButtonClassName}
                  disabled={installing || loading}
                  onClick={() => handleOpenChange(false)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className={reviewButtonClassName}
                  disabled={installing || loading || isMissingRequiredSkills || previewInvalidated}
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
        )}
      </DialogContent>
    </Dialog>
  )
}
