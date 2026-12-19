import { ImageOff } from 'lucide-react'
import { type ComponentType, useState } from 'react'

import { genUiImageSource, type GenUiProps } from '@cherrystudio/gen-ui-protocol'
import { ScrollArea } from '@cherrystudio/ui/components/primitives/scroll-area'
import { Skeleton } from '@cherrystudio/ui/components/primitives/skeleton'
import { Tooltip } from '@cherrystudio/ui/components/primitives/tooltip'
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
    return <FailedThumbnail key={src} alt={alt} aspect={aspect} />
  }
  return (
    <ImageComponent
      src={url}
      alt={alt}
      className={cn(
        'rounded-lg outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10',
        size === 'thumbnail' ? THUMBNAIL[aspect] : FULL[aspect]
      )}
      onError={() => setFailedUrl(url)}
    />
  )
}

function FailedThumbnail({ alt, aspect }: Pick<GenUiProps<'Image'>, 'alt' | 'aspect'>) {
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const hasAlt = alt.trim().length > 0
  const placeholder = (
    <span
      role="img"
      aria-label={alt}
      title={tooltipOpen ? undefined : alt}
      tabIndex={hasAlt ? 0 : undefined}
      className={cn(
        'flex max-h-64 flex-col items-center justify-center gap-1.5 overflow-hidden rounded-lg border border-border-subtle bg-background-subtle p-1 text-xs text-muted-foreground focus-visible:border-ring',
        STAND_IN.thumbnail[aspect]
      )}>
      <ImageOff className="size-4 shrink-0" aria-hidden />
      <span className="line-clamp-2 max-w-full text-center wrap-anywhere">{alt}</span>
    </span>
  )

  if (!hasAlt) return placeholder

  return (
    <Tooltip content={alt} asChild onOpenChange={setTooltipOpen} classNames={{ content: 'wrap-anywhere' }}>
      {placeholder}
    </Tooltip>
  )
}
