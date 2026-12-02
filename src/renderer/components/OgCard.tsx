import { type PropsWithChildren, useEffect, useMemo } from 'react'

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
  'og:imageAlt',
  'title',
  'description',
  'image'
] as const

function setOverflowTitle(element: HTMLElement, text: string) {
  if (element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight) {
    element.title = text
  } else {
    element.removeAttribute('title')
  }
}

export const OgCard = ({ link, show }: Props) => {
  const { metadata, isLoading, parseMetadata } = useMetaDataParser(link, METADATA_FIELDS)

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

  const title = metadata['og:title'] || metadata.title || hostname || link
  const description = metadata['og:description'] || metadata.description || link
  const imageUrl = metadata['og:image'] || metadata.image

  return (
    <Container>
      <a href={link} target="_blank" rel="noopener noreferrer" className="block text-foreground no-underline">
        {imageUrl && (
          <img
            src={imageUrl}
            alt={metadata['og:imageAlt'] || title}
            className="aspect-760/420 w-full bg-muted object-cover"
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
