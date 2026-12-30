import { Brush, ImagePlus, Link2, Trash2, Upload, X } from 'lucide-react'
import { type FC, type MouseEvent, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  type ImagePreviewAction,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { useComposerToolDispatch, useComposerToolState } from '@renderer/components/composer/ComposerToolRuntime'
import HorizontalScrollContainer from '@renderer/components/HorizontalScrollContainer'
import ImageViewer from '@renderer/components/ImageViewer'
import { toast } from '@renderer/services/toast'
import { isSupportedExtension } from '@renderer/utils/file'
import { toComposerAttachments } from '@renderer/utils/message/composerAttachment'
import { type AbsoluteFilePath, FILE_TYPE } from '@shared/types/file'
import { toSafeFileUrl } from '@shared/utils/file'
import { isHttpUrl } from '@shared/utils/url'

import { downloadImages } from '../utils/downloadImages'

function imagePreviewUrl(path: AbsoluteFilePath, ext: string): string {
  return toSafeFileUrl(path, ext.replace(/^\./, '').toLowerCase() || null)
}

// Stop button clicks from bubbling to the tile (which would open the viewer) or the input frame.
const stop = (event: MouseEvent) => event.stopPropagation()

/** Toolbar entry for adding a local or remote reference image. */
export const PaintingImageAddButton: FC = () => {
  const { t } = useTranslation()
  const { extensions } = useComposerToolState()
  const { setFiles } = useComposerToolDispatch()
  const [selecting, setSelecting] = useState(false)
  const [open, setOpen] = useState(false)
  const [showUrl, setShowUrl] = useState(false)
  const [url, setUrl] = useState('')
  const [urlInvalid, setUrlInvalid] = useState(false)
  const urlInputRef = useRef<HTMLInputElement>(null)
  const urlErrorId = useId()

  useLayoutEffect(() => {
    if (open && showUrl) urlInputRef.current?.focus()
  }, [open, showUrl])

  const importUrl = async () => {
    if (selecting) return
    const source = url.trim()
    if (!/^https?:\/\//i.test(source) || !isHttpUrl(source)) {
      setUrlInvalid(true)
      urlInputRef.current?.focus()
      return
    }
    setSelecting(true)
    try {
      const imported = await downloadImages([source], { showProxyWarning: true })
      if (imported.length) {
        const supported = imported.filter((file) => isSupportedExtension(file.ext, extensions))
        if (supported.length > 0) {
          setFiles((current) => [...current, ...toComposerAttachments(supported)])
          setUrl('')
          setOpen(false)
        }
        if (supported.length < imported.length) {
          toast.info(t('chat.input.file_not_supported_count', { count: imported.length - supported.length }))
        }
      }
    } finally {
      setSelecting(false)
    }
  }

  const pickImages = useCallback(async () => {
    if (selecting) return
    setSelecting(true)
    try {
      const picked = await window.api.file.select({
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Images', extensions: extensions.map((ext) => ext.replace(/^\./, '')) }]
      })
      if (picked?.length) {
        setFiles((current) => [...current, ...toComposerAttachments(picked)])
        setOpen(false)
      }
    } finally {
      setSelecting(false)
    }
  }, [extensions, selecting, setFiles])

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) {
          setShowUrl(false)
          setUrlInvalid(false)
        }
        setOpen(nextOpen)
      }}>
      <Tooltip asChild content={t('paintings.add_image')} isOpen={open ? false : undefined}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="shrink-0 rounded-full"
            aria-label={t('paintings.add_image')}
            disabled={selecting}>
            <ImagePlus className="size-4" aria-hidden />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        align="start"
        side="top"
        aria-label={t('paintings.add_image')}
        className={showUrl ? 'w-64 p-1.5' : 'w-auto min-w-44 p-1'}
        onClick={stop}>
        {showUrl ? (
          <form
            noValidate
            className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-1"
            onSubmit={(event) => {
              event.preventDefault()
              void importUrl()
            }}>
            <Input
              ref={urlInputRef}
              type="url"
              dir="ltr"
              className="h-7 text-sm"
              aria-label={t('paintings.add_image_url')}
              aria-invalid={urlInvalid || undefined}
              aria-describedby={urlInvalid ? urlErrorId : undefined}
              placeholder="https://"
              value={url}
              disabled={selecting}
              onChange={(event) => {
                setUrl(event.target.value)
                setUrlInvalid(false)
              }}
            />
            <Button type="submit" size="sm" variant="ghost" loading={selecting} disabled={!url.trim()}>
              {t('common.add')}
            </Button>
            <p
              id={urlErrorId}
              role="alert"
              className="col-span-full px-1 text-xs leading-tight text-error not-empty:pt-1">
              {urlInvalid ? t('richEditor.imageUploader.invalidUrl') : ''}
            </p>
          </form>
        ) : (
          <div className="grid gap-0.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-8 justify-start px-2 text-sm"
              disabled={selecting}
              onClick={() => void pickImages()}>
              <Upload className="text-muted-foreground lucide-custom" aria-hidden />
              {t('paintings.button.select.image')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-8 justify-start px-2 text-sm"
              disabled={selecting}
              onClick={() => setShowUrl(true)}>
              <Link2 className="text-muted-foreground lucide-custom" aria-hidden />
              {t('paintings.add_image_url')}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

export interface PaintingImageGalleryProps {
  maskEditable?: boolean
  hasMask?: boolean
  onEditMask?: () => void
  onClearMask?: () => void
}

/**
 * Top reference-image strip (via `ComposerSurface`'s `topContent`): a horizontally-scrolling
 * row of preview tiles (each removable, click to open the ImageViewer). Renders nothing until
 * at least one image is attached. Reads the composer's `files` from context.
 */
export const PaintingImageGallery: FC<PaintingImageGalleryProps> = ({
  maskEditable = false,
  hasMask = false,
  onEditMask,
  onClearMask
}) => {
  const { t } = useTranslation()
  const { files } = useComposerToolState()
  const { setFiles } = useComposerToolDispatch()

  // Preview items for the lightbox — image attachments only, so a non-image (e.g. a
  // pasted-text `.txt`) never renders as a broken tile. Clicking any tile opens a
  // navigable gallery starting at that image (matched by `src`).
  const previewItems = useMemo(
    () =>
      files.flatMap((file) =>
        // A path-less attachment (message-editing round-trip) has no local file
        // to preview; `flatMap` also narrows `file.path` for `imagePreviewUrl`.
        file.type === FILE_TYPE.IMAGE && file.path
          ? [{ id: file.fileTokenSourceId, src: imagePreviewUrl(file.path, file.ext), alt: file.origin_name }]
          : []
      ),
    [files]
  )

  const baseMaskToolbarActions = useMemo<ImagePreviewAction[] | undefined>(() => {
    if (!maskEditable || !onEditMask) return undefined
    const actions: ImagePreviewAction[] = [
      {
        id: 'edit-mask',
        icon: <Brush className="size-4" />,
        label: hasMask ? t('paintings.mask.active') : t('paintings.mask.edit'),
        onSelect: (_item, context) => {
          context.close()
          onEditMask()
        }
      }
    ]
    if (hasMask && onClearMask) {
      actions.push({
        id: 'clear-mask',
        icon: <Trash2 className="size-4" />,
        label: t('paintings.mask.clear'),
        onSelect: (_item, context) => {
          onClearMask()
          context.close()
        }
      })
    }
    return actions
  }, [hasMask, maskEditable, onClearMask, onEditMask, t])

  const removeImage = useCallback(
    (sourceId: string) => {
      setFiles((current) => current.filter((file) => file.fileTokenSourceId !== sourceId))
    },
    [setFiles]
  )

  if (previewItems.length === 0) return null

  return (
    <div className="px-3.5 pt-2.5">
      <HorizontalScrollContainer dependencies={[previewItems.length]} gap="6px">
        {previewItems.map((item, index) => {
          const isMaskBase = maskEditable && index === 0
          return (
            <span
              key={item.id}
              className="group/tile relative inline-flex size-14 shrink-0 overflow-hidden rounded-lg border border-border-subtle">
              <ImageViewer
                src={item.src}
                alt={item.alt}
                draggable={false}
                className="size-full cursor-pointer object-cover"
                preview={{
                  items: previewItems,
                  toolbarActions: isMaskBase ? baseMaskToolbarActions : undefined
                }}
              />
              {isMaskBase && hasMask && (
                <span
                  aria-label={t('paintings.mask.active')}
                  title={t('paintings.mask.active')}
                  className="pointer-events-none absolute bottom-0.5 left-0.5 z-1 inline-flex size-4 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-xs">
                  <Brush className="size-2.5" aria-hidden />
                </span>
              )}
              <button
                type="button"
                aria-label={t('common.delete')}
                title={t('common.delete')}
                onMouseDown={stop}
                onClick={(event) => {
                  stop(event)
                  removeImage(item.id)
                }}
                className="absolute top-0.5 right-0.5 z-1 inline-flex size-4 items-center justify-center rounded-full bg-black/55 text-white opacity-0 transition-opacity group-focus-within/tile:opacity-100 group-hover/tile:opacity-100">
                <X className="size-3" aria-hidden />
              </button>
            </span>
          )
        })}
      </HorizontalScrollContainer>
    </div>
  )
}
