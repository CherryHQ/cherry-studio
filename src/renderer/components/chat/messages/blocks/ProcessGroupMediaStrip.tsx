import React, { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import ImageViewer from '@renderer/components/ImageViewer'
import { toolResultService, type ToolResultSnapshot } from '@renderer/services/aiTransport'
import type { DeferredToolResultRef } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

import {
  extractMcpResultMedia,
  extractProcessGroupFilmstripMedia,
  filterFilmstripMcpResultMedia,
  type McpResultAudioItem,
  type McpResultVideoItem
} from '../tools/shared/mcpResultMedia'
import ImageBlock from './ImageBlock'

const LazyToolAudioBlock = lazy(async () => {
  const module = await import('../tools/agent/ToolAudioBlock')
  return { default: module.ToolAudioBlock }
})
const LazyMessageVideo = lazy(() => import('../frame/MessageVideo'))

const MAX_VISIBLE_FILMSTRIP_IMAGES = 6
const MAX_VISIBLE_FILMSTRIP_PLAYABLES = 2
const PREVIEW_OPTIONS = { purpose: 'preview' } as const

function deferredRefKey(ref: DeferredToolResultRef): string {
  return `${ref.topicId}\0${ref.messageId}\0${ref.toolCallId}\0${ref.partId ?? ''}`
}

function useDeferredFilmstripMedia(refs: readonly DeferredToolResultRef[], showAll: boolean) {
  const activeRefs = useMemo(
    () => (showAll || refs.length <= MAX_VISIBLE_FILMSTRIP_IMAGES ? refs : refs.slice(-MAX_VISIBLE_FILMSTRIP_IMAGES)),
    [refs, showAll]
  )
  const [snapshots, setSnapshots] = useState<Record<string, ToolResultSnapshot>>({})

  useEffect(() => {
    if (activeRefs.length === 0) {
      setSnapshots({})
      return
    }
    const initial: Record<string, ToolResultSnapshot> = {}
    const unsubscribes: Array<() => void> = []
    for (const ref of activeRefs) {
      const key = deferredRefKey(ref)
      initial[key] = toolResultService.getSnapshot(ref, PREVIEW_OPTIONS)
      unsubscribes.push(
        toolResultService.subscribe(ref, PREVIEW_OPTIONS, (state) => {
          setSnapshots((prev) => (prev[key] === state ? prev : { ...prev, [key]: state }))
        })
      )
    }
    setSnapshots(initial)
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe()
    }
  }, [activeRefs])

  return useMemo(() => {
    const images: string[] = []
    const audios: McpResultAudioItem[] = []
    const videos: McpResultVideoItem[] = []
    for (const ref of activeRefs) {
      const state = snapshots[deferredRefKey(ref)]
      if (!state || state.status !== 'ready' || state.purpose === 'text-range') continue
      const media = filterFilmstripMcpResultMedia(
        extractMcpResultMedia(state.output, { truncated: state.purpose === 'preview' && state.truncated })
      )
      for (const img of media.images) images.push(img.src)
      audios.push(...media.audios)
      videos.push(...media.videos)
    }
    return { images, audios, videos }
  }, [activeRefs, snapshots])
}

/**
 * Compact media filmstrip rendered beneath a collapsed `MessageProcessGroup`.
 * Keeps high-frequency screenshots (e.g. browser/computer use) to a single bounded row
 * while letting users click any frame to scrub the full gallery in the Lightbox.
 */
export const ProcessGroupMediaStrip = React.memo(function ProcessGroupMediaStrip({
  parts
}: {
  parts: readonly CherryMessagePart[]
}) {
  const { t } = useTranslation()
  const [showAllImages, setShowAllImages] = useState(false)
  const [showAllPlayables, setShowAllPlayables] = useState(false)
  const summary = useMemo(() => extractProcessGroupFilmstripMedia(parts), [parts])
  const deferred = useDeferredFilmstripMedia(summary.deferredRefs, showAllImages)

  const allImages = useMemo(
    () => (deferred.images.length > 0 ? [...summary.images, ...deferred.images] : summary.images),
    [summary.images, deferred.images]
  )
  const allAudios = useMemo(
    () => (deferred.audios.length > 0 ? [...summary.audios, ...deferred.audios] : summary.audios),
    [summary.audios, deferred.audios]
  )
  const allVideos = useMemo(
    () => (deferred.videos.length > 0 ? [...summary.videos, ...deferred.videos] : summary.videos),
    [summary.videos, deferred.videos]
  )

  const previewItems = useMemo(() => allImages.map((src, index) => ({ id: `${index}:${src}`, src })), [allImages])

  if (allImages.length === 0 && allAudios.length === 0 && allVideos.length === 0) {
    return null
  }

  const hiddenImageCount =
    !showAllImages && allImages.length > MAX_VISIBLE_FILMSTRIP_IMAGES
      ? allImages.length - MAX_VISIBLE_FILMSTRIP_IMAGES
      : 0
  const visibleImages = hiddenImageCount > 0 ? allImages.slice(-MAX_VISIBLE_FILMSTRIP_IMAGES) : allImages
  const visibleImageStart = allImages.length - visibleImages.length

  const hiddenAudioCount =
    !showAllPlayables && allAudios.length > MAX_VISIBLE_FILMSTRIP_PLAYABLES
      ? allAudios.length - MAX_VISIBLE_FILMSTRIP_PLAYABLES
      : 0
  const visibleAudios = hiddenAudioCount > 0 ? allAudios.slice(-MAX_VISIBLE_FILMSTRIP_PLAYABLES) : allAudios

  const hiddenVideoCount =
    !showAllPlayables && allVideos.length > MAX_VISIBLE_FILMSTRIP_PLAYABLES
      ? allVideos.length - MAX_VISIBLE_FILMSTRIP_PLAYABLES
      : 0
  const visibleVideos = hiddenVideoCount > 0 ? allVideos.slice(-MAX_VISIBLE_FILMSTRIP_PLAYABLES) : allVideos

  return (
    <div data-testid="process-group-media-strip" className="mt-1.5 flex min-w-0 flex-col gap-1.5">
      {allImages.length === 1 ? (
        <ImageBlock images={[allImages[0]]} isSingle thumbnail />
      ) : allImages.length > 1 ? (
        <div
          data-testid="process-group-media-filmstrip"
          className="flex min-w-0 items-center gap-1.5 overflow-x-auto py-0.5">
          {hiddenImageCount > 0 ? (
            <button
              type="button"
              data-testid="process-group-media-strip-more"
              aria-label={`${t('common.expand')} (+${hiddenImageCount})`}
              onClick={() => setShowAllImages(true)}
              className="flex h-14 min-w-12 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border-subtle bg-background-subtle px-2 text-xs font-medium text-muted-foreground tabular-nums transition-colors hover:bg-accent hover:text-foreground">
              +{hiddenImageCount}
            </button>
          ) : null}
          {visibleImages.map((src, index) => (
            <ImageViewer
              key={`${visibleImageStart + index}:${src}`}
              src={src}
              alt={t('message.tools.output_image_alt')}
              preview={{ items: previewItems }}
              className="h-14 w-20 shrink-0 rounded-md object-cover outline outline-1 -outline-offset-1 outline-border-subtle"
            />
          ))}
        </div>
      ) : null}

      {visibleVideos.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          {hiddenVideoCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowAllPlayables(true)}
              className="w-fit cursor-pointer rounded-md border border-border-subtle bg-background-subtle px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums transition-colors hover:bg-accent hover:text-foreground">
              +{hiddenVideoCount}
            </button>
          ) : null}
          {visibleVideos.map((video, index) => (
            <div key={`${index}:${video.url ?? video.filePath ?? ''}`} className="min-w-0">
              <Suspense fallback={null}>
                <LazyMessageVideo url={video.url} filePath={video.filePath} />
              </Suspense>
            </div>
          ))}
        </div>
      ) : null}

      {visibleAudios.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          {hiddenAudioCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowAllPlayables(true)}
              className="w-fit cursor-pointer rounded-md border border-border-subtle bg-background-subtle px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums transition-colors hover:bg-accent hover:text-foreground">
              +{hiddenAudioCount}
            </button>
          ) : null}
          {visibleAudios.map((audio, index) => (
            <div key={`${index}:${audio.url ?? audio.mimeType}`} className="min-w-0">
              <Suspense fallback={null}>
                <LazyToolAudioBlock data={audio.data} url={audio.url} mimeType={audio.mimeType} />
              </Suspense>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
})
