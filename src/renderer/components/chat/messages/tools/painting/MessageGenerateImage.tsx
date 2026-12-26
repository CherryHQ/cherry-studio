import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Spinner } from '@cherrystudio/ui'
import { useOptionalMessageListActions } from '@renderer/components/chat/messages/MessageListProvider'
import { ipcApi } from '@renderer/ipc'
import { toSafeFileUrl } from '@shared/utils/file'

import ImageBlock from '../../blocks/ImageBlock'
import { getToolCallRawOutput, isToolCallError, type ToolCallView } from '../model/toolCallView'
import { ToolApprovalOutcome } from '../shared/ToolApprovalOutcome'
import { useToolCallPreview } from '../useToolCallPreview'
import { parseGeneratedImageOutput } from './generateImageTool'

/**
 * Resolve `generate_image` output FileEntry ids to renderable `file://` URLs.
 * The tool returns only `{ id, name }`; the on-disk path comes from a separate
 * `getPhysicalPath` IPC (same round-trip the Paintings page uses). Keyed on the
 * joined id string so the effect doesn't re-fire on every render (safeParse
 * hands back a fresh array each time).
 *
 * `failed` distinguishes "still resolving" (urls empty, not failed) from
 * "resolution failed" (urls empty, failed) — e.g. a historical message whose
 * file was since deleted — so the caller can show an error instead of a spinner
 * that never resolves.
 */
interface ResolvedGeneratedImage {
  id: string
  name: string
  url: string
}

function useGeneratedImageUrls(items: Array<{ id: string; name: string }>): {
  images: ResolvedGeneratedImage[]
  failed: boolean
} {
  const key = items.map((item) => item.id).join(',')
  const [state, setState] = useState<{ images: ResolvedGeneratedImage[]; failed: boolean }>({
    images: [],
    failed: false
  })
  // Key of the last completed resolution: an <Activity> re-show re-runs the
  // effect with an unchanged key, and re-resolving would blank the tiles and
  // re-pay one getPhysicalPath IPC per image.
  const resolvedKeyRef = useRef<string | null>(null)
  useEffect(() => {
    const list = key ? key.split(',') : []
    if (list.length === 0) {
      resolvedKeyRef.current = null
      setState((current) => (current.images.length === 0 && !current.failed ? current : { images: [], failed: false }))
      return
    }
    if (resolvedKeyRef.current === key) return
    let cancelled = false
    // Back to "resolving" for this id set (drops any stale failed flag from a previous set).
    setState({ images: [], failed: false })
    // Resolve each id independently so one deleted/unreadable FileEntry drops only its own tile
    // instead of blanking the whole group; only flag `failed` when every id fails to resolve.
    // Per-item try/catch means the outer promise never rejects, so it is fire-and-forget (`void`).
    void Promise.all(
      list.map(async (id) => {
        try {
          return toSafeFileUrl(await ipcApi.request('file.get_physical_path', { id }), null)
        } catch {
          return null
        }
      })
    ).then((resolved) => {
      if (cancelled) return
      const images = resolved.flatMap((url, index) => (url ? [{ ...items[index], url }] : []))
      resolvedKeyRef.current = key
      setState({ images, failed: images.length === 0 })
    })
    return () => {
      cancelled = true
    }
  }, [items, key])
  return state
}

function ImageDimensions({ url }: { url: string }) {
  const { t } = useTranslation()
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null | undefined>()
  useEffect(() => {
    const image = new Image()
    setDimensions(undefined)
    image.onload = () => setDimensions({ width: image.naturalWidth, height: image.naturalHeight })
    image.onerror = () => setDimensions(null)
    image.src = url
    return () => {
      image.onload = null
      image.onerror = null
    }
  }, [url])
  if (dimensions === undefined) return null
  if (dimensions === null) return <NoteText>{t('chat.input.tools.generate_image.dimensions_unavailable')}</NoteText>
  const { width, height } = dimensions
  let a = width
  let b = height
  while (b) [a, b] = [b, a % b]
  const divisor = width && height ? a : 1
  return (
    <NoteText>
      {t('chat.input.tools.generate_image.actual_dimensions', {
        width,
        height,
        ratio: `${width / divisor}:${height / divisor}`
      })}
    </NoteText>
  )
}

const NoteText = ({ children }: { children: React.ReactNode }) => (
  <span className="flex min-w-0 items-center py-0.5 text-[13px] leading-5 text-muted-foreground">{children}</span>
)

export const MessageGenerateImageToolTitle = ({ view: originalView }: { view: ToolCallView }) => {
  const { view } = useToolCallPreview(originalView)
  const { t } = useTranslation()
  const { addGeneratedImageToComposer } = useOptionalMessageListActions('tool') ?? {}
  const rawOutput = getToolCallRawOutput(view)
  const { inlineUrls, items } = useMemo(() => parseGeneratedImageOutput(rawOutput), [rawOutput])
  const { images: resolvedImages, failed: resolveFailed } = useGeneratedImageUrls(items)
  const images =
    inlineUrls.length > 0 ? inlineUrls.map((url, index) => ({ url, name: items[index]?.name ?? '' })) : resolvedImages
  const urls = images.map((image) => image.url)
  const useAsReference = addGeneratedImageToComposer
    ? (index: number) => {
        const image = images[index]
        if (image) return addGeneratedImageToComposer({ url: image.url, name: image.name })
      }
    : undefined

  if (view.execution.phase === 'denied' || view.approval?.approved === false) {
    return (
      <ToolApprovalOutcome
        approval={
          view.approval ?? {
            approved: false,
            ...(view.execution.phase === 'denied' && view.execution.reason ? { reason: view.execution.reason } : {})
          }
        }
      />
    )
  }

  // Still running (streaming-input / running / awaiting-approval).
  if (view.execution.phase !== 'done' && !isToolCallError(view)) {
    return <Spinner text={<NoteText>{t('chat.input.tools.generate_image.generating')}</NoteText>} />
  }

  // Failure: a returned `{ error }` note, a thrown error, or files we could no longer resolve to a
  // path (`resolveFailed`) — otherwise the success branch below would spin forever. The main-side
  // `{ error }` / MCP text are English, model-facing notes; show localized UI copy instead of piping
  // them straight to the user (i18n: all user-visible strings go through i18next).
  if (urls.length === 0 && (items.length === 0 || resolveFailed)) {
    return <NoteText>{t('chat.input.tools.generate_image.failed')}</NoteText>
  }

  // No card chrome — just a caption and the image(s) laid out like any other image group
  // (single = bare, multiple = flex-wrap grid; mirrors MessagePartsRenderer).
  const isSingle = Math.max(items.length, urls.length) === 1
  return (
    <div className="group/tool my-px flex flex-col gap-1 first:mt-0 first:pt-0">
      <NoteText>{t('chat.input.tools.generate_image.title')}</NoteText>
      {isSingle ? (
        <ImageBlock images={urls} isPending={urls.length === 0} isSingle onUseAsReference={useAsReference} />
      ) : urls.length > 0 ? (
        <ImageBlock images={urls} isSingle={false} onUseAsReference={useAsReference} />
      ) : (
        <div className="flex flex-wrap gap-2.5">
          {items.map((item) => (
            <ImageBlock key={item.id} images={[]} isPending isSingle={false} />
          ))}
        </div>
      )}
      {images.map((image, index) => (
        <ImageDimensions key={`${image.url}-${index}`} url={image.url} />
      ))}
    </div>
  )
}
