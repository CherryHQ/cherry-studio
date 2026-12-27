import { type PropsWithChildren, useEffect, useMemo, useState } from 'react'

import { Skeleton } from '@cherrystudio/ui'
import { useMetaDataParser } from '@renderer/hooks/useMetaDataParser'

type Props = {
  link: string
  show: boolean
}

const METADATA_FIELDS = [
  'og:title',
  'og:description',
  'og:image',
  'og:image:alt',
  'og:imageAlt',
  'title',
  'description',
  'image'
] as const

type ImageLoadState = {
  url: string
  stage: 'no-cors' | 'failed'
}

function setOverflowTitle(element: HTMLElement, text: string) {
  if (element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight) {
    element.title = text
  } else {
    element.removeAttribute('title')
  }
}

// Decoding a URL for requests or navigation can turn path data such as %23 into a fragment.
function displayUrl(link: string): string {
  try {
    return decodeURIComponent(link)
  } catch {
    return link
  }
}

export const OgCard = ({ link, show }: Props) => {
  const { metadata, isLoading, parseMetadata } = useMetaDataParser(link, METADATA_FIELDS)
  const [imageLoadState, setImageLoadState] = useState<ImageLoadState | null>(null)

  const hostname = useMemo(() => {
    try {
      return new URL(link).hostname
    } catch {
      return null
    }
  }, [link])

  useEffect(() => {
    // use show to lazy loading
    if (show && isLoading) {
      void parseMetadata()
    }
  }, [parseMetadata, isLoading, show])

  if (isLoading) {
    return <CardSkeleton />
  }

  const title = metadata['og:title'] || metadata.title || hostname || displayUrl(link)
  const description = metadata['og:description'] || metadata.description || displayUrl(link)
  const imageUrl = metadata['og:image'] || metadata.image
  const imageAlt = metadata['og:image:alt'] || metadata['og:imageAlt'] || title
  const imageStage = imageUrl && imageLoadState?.url === imageUrl ? imageLoadState.stage : 'cors'

  return (
    <Container>
      <a href={link} target="_blank" rel="noopener noreferrer" className="block text-foreground no-underline">
        {imageUrl && imageStage !== 'failed' && (
          <img
            key={`${imageUrl}:${imageStage}`}
            src={imageUrl}
            alt={imageAlt}
            crossOrigin={imageStage === 'cors' ? 'anonymous' : undefined}
            referrerPolicy="no-referrer"
            className="aspect-760/420 w-full bg-muted object-cover"
            onError={() => {
              // Retry once without crossOrigin for hosts rejecting CORS mode, then hide broken images.
              setImageLoadState({
                url: imageUrl,
                stage: imageStage === 'cors' ? 'no-cors' : 'failed'
              })
            }}
          />
        )}
        <div className="flex flex-col gap-1 px-3 py-2.5">
          <div
            className="truncate text-sm font-medium"
            onMouseEnter={({ currentTarget }) => setOverflowTitle(currentTarget, title)}>
            {title}
          </div>
          <div
            className="line-clamp-2 text-xs wrap-anywhere text-muted-foreground"
            onMouseEnter={({ currentTarget }) => setOverflowTitle(currentTarget, description)}>
            {description}
          </div>
        </div>
      </a>
    </Container>
  )
}

const Container = ({ children }: PropsWithChildren<{}>) => {
  return (
    <div className="w-100 max-w-[calc(100vw-32px)] overflow-hidden rounded-lg border border-border bg-background">
      {children}
    </div>
  )
}

const CardSkeleton = () => {
  return (
    <Container>
      <Skeleton className="aspect-760/420 w-full rounded-none" />
      <div className="flex flex-col gap-1.5 px-3 py-2.5">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-3 w-full" />
      </div>
    </Container>
  )
}
