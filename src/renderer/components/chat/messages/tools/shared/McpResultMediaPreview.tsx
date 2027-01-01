import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'

import { ScrollArea } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import { tryFileUrlToPath } from '@shared/utils/file'

import ImageBlock from '../../blocks/ImageBlock'
import Link from '../../markdown/Link'
import { ClickableFilePath } from './ClickableFilePath'
import type { ExtractedMcpResultMedia } from './mcpResultMedia'
import { ToolResultLinkList } from './ToolResultLinkList'
import { getToolResultLinks, type ToolResultLinkData } from './toolResultLinks'

const LazyToolAudioBlock = lazy(async () => {
  const module = await import('../agent/ToolAudioBlock')
  return { default: module.ToolAudioBlock }
})
const LazyMessageVideo = lazy(() => import('../../frame/MessageVideo'))

/** Inline renderer for MCP multimedia blocks (images, video, audio, resources, resource_links). */
export function McpResultMediaPreview({ media, className }: { media: ExtractedMcpResultMedia; className?: string }) {
  const { t } = useTranslation()

  const imageSources = media.images.map((item) => item.src)
  const httpLinks: ToolResultLinkData[] = []
  const otherLinks: ExtractedMcpResultMedia['resourceLinks'][number][] = []
  for (const link of media.resourceLinks) {
    const resolved = getToolResultLinks({
      type: 'resource_link',
      uri: link.uri,
      name: link.name,
      ...(link.title ? { title: link.title } : {}),
      ...(link.mimeType ? { mimeType: link.mimeType } : {})
    })
    if (resolved?.length) {
      httpLinks.push(...resolved)
    } else {
      otherLinks.push(link)
    }
  }

  return (
    <div className={cn('mt-1.5 flex min-w-0 flex-col gap-2', className)}>
      {imageSources.length > 0 ? <ImageBlock images={imageSources} isSingle={imageSources.length === 1} /> : null}

      {media.videos.map((video, index) => (
        <div key={`${index}:${video.url ?? video.filePath ?? ''}`} className="min-w-0">
          <Suspense fallback={null}>
            <LazyMessageVideo url={video.url} filePath={video.filePath} />
          </Suspense>
        </div>
      ))}

      {media.audios.map((audio, index) => (
        <div key={`${index}:${audio.url ?? audio.mimeType}`} className="min-w-0">
          <Suspense fallback={null}>
            <LazyToolAudioBlock data={audio.data} url={audio.url} mimeType={audio.mimeType} />
          </Suspense>
        </div>
      ))}

      {httpLinks.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1">
          <ToolResultLinkList links={httpLinks} />
        </div>
      ) : null}

      {otherLinks.map((link, index) => {
        const label = link.title ?? link.name
        const filePath = tryFileUrlToPath(link.uri)
        return (
          <div key={`${index}:${link.uri}`} className="flex min-w-0 flex-col gap-0.5 text-sm">
            {filePath ? (
              <ClickableFilePath path={filePath} displayName={label} />
            ) : (
              <span className="break-all text-muted-foreground">{label}</span>
            )}
            {link.description ? <p className="text-xs text-muted-foreground">{link.description}</p> : null}
          </div>
        )
      })}

      {media.resources.map((resource, index) => {
        const filePath = tryFileUrlToPath(resource.uri)
        const label = resource.filename ?? resource.uri
        const downloadHref =
          resource.url !== undefined
            ? resource.url
            : resource.blob !== undefined
              ? `data:application/octet-stream;base64,${resource.blob}`
              : undefined
        return (
          <div
            key={`${index}:${resource.uri}`}
            className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border-subtle bg-background-subtle/50 p-2 text-sm">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {filePath ? (
                  <ClickableFilePath path={filePath} displayName={label} />
                ) : /^https?:\/\//i.test(resource.uri) ? (
                  <Link href={resource.uri}>{label}</Link>
                ) : (
                  <span className="truncate font-mono text-xs text-foreground">{label}</span>
                )}
                {resource.mimeType ? <span className="text-xs text-muted-foreground">{resource.mimeType}</span> : null}
              </div>
              {downloadHref !== undefined ? (
                <a
                  className="shrink-0 text-xs text-link hover:underline focus-visible:underline focus-visible:outline-hidden"
                  download={resource.filename ?? 'resource'}
                  href={downloadHref}>
                  {t('common.download')}
                </a>
              ) : null}
            </div>
            {resource.text !== undefined ? (
              <ScrollArea
                className="max-h-48 rounded-md bg-background-subtle font-mono text-xs"
                contentProps={{ className: 'p-2' }}>
                <pre className="selectable break-words whitespace-pre-wrap text-foreground">{resource.text}</pre>
              </ScrollArea>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
