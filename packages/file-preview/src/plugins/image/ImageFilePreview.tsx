import { ImageOff, LoaderCircle } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  DialogPortalContainerProvider,
  EmptyState,
  ImagePreviewDialog,
  type ImagePreviewLabels,
  ImagePreviewViewport,
  useImagePreviewTransform
} from '@cherrystudio/ui'

import { FilePreviewLayout } from '../../FilePreviewLayout'
import { FilePreviewTooLarge } from '../../FilePreviewTooLarge'
import { usePreviewHost } from '../../previewContext'
import { PreviewError, readPreviewDocument } from '../../source'
import type { FilePreviewPluginProps } from '../../types'
import { imageFilePreviewPlugin } from './imageFilePreviewPlugin'
import { ImageFilePreviewToolbar } from './ImageFilePreviewToolbar'

const IMAGE_PREVIEW_MAX_SIZE_BYTES = 64 * 1024 * 1024
const IMAGE_MEDIA_TYPE_BY_EXTENSION: Record<string, string> = {
  svg: 'image/svg+xml',
  jpg: 'image/jpeg',
  ico: 'image/x-icon'
}

export default function ImageFilePreview({ sourceId, fileName, document, mediaType }: FilePreviewPluginProps) {
  const { t } = useTranslation()
  const { dialogPortalContainer, errorDetail, failDocument, isCurrentDocument, root } = usePreviewHost()
  const [previewSource, setPreviewSource] = useState<{ mediaType: string; url: string } | null>(null)
  const objectUrlRef = useRef<string | null>(null)
  const [status, setStatus] = useState<'error' | 'loading' | 'ready' | 'too_large'>('loading')
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const transformControls = useImagePreviewTransform()
  const [loadedDocument, setLoadedDocument] = useState(document)
  const [pendingTransform, setPendingTransform] = useState(transformControls.transform)
  if (loadedDocument !== document) {
    setLoadedDocument(document)
    setStatus('loading')
  }
  // Keep the last decoded view; loading geometry can temporarily clamp live offsets.
  useLayoutEffect(() => {
    if (status === 'ready') setPendingTransform(transformControls.transform)
  }, [status, transformControls.transform])
  const dialogLabels = useMemo<Partial<ImagePreviewLabels>>(
    () => ({
      close: t('common.close'),
      dialogTitle: t('preview.label'),
      flipHorizontal: t('preview.flip_horizontal'),
      flipVertical: t('preview.flip_vertical'),
      next: t('common.next'),
      previous: t('common.previous'),
      reset: t('preview.reset'),
      rotateLeft: t('preview.rotate_left'),
      rotateRight: t('preview.rotate_right'),
      zoomIn: t('preview.zoom_in'),
      zoomOut: t('preview.zoom_out')
    }),
    [t]
  )
  const openDialog = useCallback(() => setIsDialogOpen(true), [])
  const releaseImageUrl = useCallback(() => {
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current)
    objectUrlRef.current = null
  }, [])
  const item = useMemo(
    () => ({
      id: `${sourceId}:${document.revision}`,
      mediaType: previewSource?.mediaType,
      src: previewSource?.url ?? '',
      alt: fileName,
      title: fileName
    }),
    [fileName, sourceId, document.revision, previewSource]
  )

  useEffect(() => {
    const controller = new AbortController()
    setStatus('loading')
    setPreviewSource(null)
    void readPreviewDocument(document, IMAGE_PREVIEW_MAX_SIZE_BYTES, controller.signal)
      .then((bytes) => {
        if (controller.signal.aborted || isCurrentDocument?.() === false) return
        const extension = fileName.split('.').at(-1)?.toLowerCase()
        const normalizedMediaType = mediaType?.split(';', 1)[0].trim().toLowerCase()
        const mime =
          normalizedMediaType && imageFilePreviewPlugin.mediaTypes.includes(normalizedMediaType)
            ? normalizedMediaType
            : (IMAGE_MEDIA_TYPE_BY_EXTENSION[extension ?? ''] ?? `image/${extension}`)
        objectUrlRef.current = URL.createObjectURL(new Blob([bytes], { type: mime }))
        setPreviewSource({ mediaType: mime, url: objectUrlRef.current })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isCurrentDocument?.() === false) return
        failDocument?.(error)
        setIsDialogOpen(false)
        setStatus(error instanceof PreviewError && error.code === 'too_large' ? 'too_large' : 'error')
      })
    return () => {
      controller.abort()
      releaseImageUrl()
    }
  }, [document, fileName, mediaType, failDocument, releaseImageUrl, isCurrentDocument])

  if (status === 'too_large') {
    return (
      <FilePreviewLayout.Frame>
        <FilePreviewLayout.Content>
          <FilePreviewTooLarge sizeBytes={document.size} limitBytes={IMAGE_PREVIEW_MAX_SIZE_BYTES} />
        </FilePreviewLayout.Content>
      </FilePreviewLayout.Frame>
    )
  }

  if (status === 'error') {
    return (
      <FilePreviewLayout.Frame>
        <FilePreviewLayout.Content>
          <div role="alert" className="h-full">
            <EmptyState
              icon={ImageOff}
              title={t('file_preview.load_error.title')}
              description={t('file_preview.load_error.description')}
              detail={errorDetail}
              className="h-full"
            />
          </div>
        </FilePreviewLayout.Content>
      </FilePreviewLayout.Frame>
    )
  }

  return (
    <FilePreviewLayout.Frame>
      <ImageFilePreviewToolbar
        disabled={status !== 'ready'}
        onOpenDialog={openDialog}
        transformControls={transformControls}
      />
      <FilePreviewLayout.Content fitViewport>
        <div className="relative flex h-full min-h-full min-w-full items-center justify-center p-4">
          {status === 'loading' && (
            <div
              role="status"
              className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-muted-foreground">
              <LoaderCircle className="size-4 animate-spin" aria-hidden />
              <span>{t('file_preview.loading')}</span>
            </div>
          )}
          {previewSource ? (
            <ImagePreviewViewport
              className="h-full min-h-full w-full"
              imageClassName={status === 'loading' ? 'opacity-0' : undefined}
              item={item}
              transformControls={transformControls}
              onLoad={() => {
                if (isCurrentDocument?.() === false) return
                transformControls.update(pendingTransform)
                setStatus('ready')
              }}
              onError={() => {
                if (isCurrentDocument?.() === false) return
                const error = new Error(`Failed to load image preview: ${sourceId}`)
                failDocument?.(error)
                releaseImageUrl()
                setPreviewSource(null)
                setIsDialogOpen(false)
                setStatus('error')
              }}
            />
          ) : null}
        </div>
      </FilePreviewLayout.Content>
      {/* Keep Escape dismissal inside the lightbox from bubbling to a host file-preview overlay. */}
      <div
        className="contents"
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation()
        }}>
        <DialogPortalContainerProvider container={dialogPortalContainer ?? root ?? null}>
          <ImagePreviewDialog
            className="[--image-preview-titlebar-height:env(titlebar-area-height,0px)]"
            items={previewSource ? [item] : []}
            labels={dialogLabels}
            onOpenChange={setIsDialogOpen}
            open={isDialogOpen && status === 'ready' && Boolean(previewSource)}
          />
        </DialogPortalContainerProvider>
      </div>
    </FilePreviewLayout.Frame>
  )
}
