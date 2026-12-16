import { ImageOff } from 'lucide-react'
import { type ComponentType, useState } from 'react'

import { genUiImageSource, type GenUiProps } from '@cherrystudio/gen-ui-protocol'
import { ScrollArea } from '@cherrystudio/ui/components/primitives/scroll-area'
import { Skeleton } from '@cherrystudio/ui/components/primitives/skeleton'
import { cn } from '@cherrystudio/ui/lib/utils'

import { useGenUi } from './context'

export interface GenUiImageComponentProps {
  src: string
  alt: string
  className: string
  onError: () => void
}

/** Draws a loadable image, for example with a preview on click. */
export type GenUiImageComponent = ComponentType<GenUiImageComponentProps>

const PlainImage: GenUiImageComponent = ({ alt, ...props }) => <img alt={alt} {...props} />

// Width is capped rather than height, so a cropped picture keeps its shape.
const FULL = {
  auto: 'max-h-96 w-fit max-w-full min-w-0 object-contain',
  square: 'aspect-square w-full max-w-96 min-w-0 object-cover',
  landscape: 'aspect-[4/3] w-full max-w-lg min-w-0 object-cover'
} as const
const THUMBNAIL = {
  auto: 'max-h-16 w-fit max-w-16 shrink-0 object-contain',
  square: 'size-16 shrink-0 object-cover',
  landscape: 'aspect-[4/3] h-16 shrink-0 object-cover'
} as const
// What stands in for a picture has no shape of its own, so `auto` needs one.
const STAND_IN = {
  full: { ...FULL, auto: 'h-40 w-full max-w-lg min-w-0' },
  thumbnail: { ...THUMBNAIL, auto: 'size-16 shrink-0' }
} as const

/** `pending` holds the space while the source may still be half written. */
export function GenUiImage({ src, alt, aspect, size, pending }: GenUiProps<'Image'> & { pending: boolean }) {
  const { imageComponent: ImageComponent = PlainImage, resolveImagePath } = useGenUi()
  const [failedUrl, setFailedUrl] = useState<string>()

  if (pending) return <Skeleton className={cn('rounded-lg', STAND_IN[size][aspect])} />

  const source = genUiImageSource(src)
  const url = source?.kind === 'file' ? resolveImagePath?.(source.path) : source?.url
  if ((!url || url === failedUrl) && size === 'full') {
    return (
      <div
        className={cn(
          'flex flex-col items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-background-subtle py-2 text-xs text-muted-foreground',
          STAND_IN.full[aspect],
          'max-h-64 min-h-20'
        )}>
        <ImageOff className="size-4 shrink-0" aria-hidden />
        <ScrollArea
          type="auto"
          className="min-h-0 w-full"
          viewportProps={{ role: 'img', 'aria-label': alt, className: 'rounded-sm' }}
          contentProps={{ className: 'px-3 text-center wrap-anywhere' }}>
          {alt}
        </ScrollArea>
      </div>
    )
  }
  if (!url || url === failedUrl) {
    const isThumbnail = size === 'thumbnail'
    return (
      <span
        role="img"
        aria-label={alt}
        title={isThumbnail ? alt : undefined}
        className={cn(
          'flex flex-col items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-background-subtle text-xs text-muted-foreground',
          isThumbnail ? 'overflow-hidden p-1' : 'p-2',
          STAND_IN[size][aspect],
          'max-h-64'
        )}>
        <ImageOff className="size-4 shrink-0" aria-hidden />
        <span className={cn('max-w-full text-center wrap-anywhere', isThumbnail ? 'line-clamp-2' : 'line-clamp-3')}>
          {alt}
        </span>
      </span>
    )
  }
  return (
    <ImageComponent
      src={url}
      alt={alt}
      className={cn(
        'rounded-lg border border-black/10 focus-visible:border-ring dark:border-white/10 dark:focus-visible:border-ring',
        size === 'thumbnail' ? THUMBNAIL[aspect] : FULL[aspect]
      )}
      onError={() => setFailedUrl(url)}
    />
  )
}
