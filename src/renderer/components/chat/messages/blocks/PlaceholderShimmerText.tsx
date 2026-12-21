import { use, type ComponentPropsWithoutRef, type CSSProperties } from 'react'

import { DisclosureScopeContext } from '../hooks/useMessageDisclosureState'

export function PlaceholderShimmerText({ className, style, ...props }: ComponentPropsWithoutRef<'span'>) {
  if (use(DisclosureScopeContext)) return <span className={className} style={style} {...props} />
  return (
    <span
      className={[
        'animation-shimmer motion-safe:![animation-duration:2.4s] motion-reduce:!animate-none motion-reduce:!bg-none motion-reduce:!text-muted-foreground',
        className
      ]
        .filter(Boolean)
        .join(' ')}
      style={
        {
          // These owner-local colors are animation stops, not content foreground roles.
          '--animation-shimmer-mid': 'color-mix(in srgb, var(--foreground) 85%, transparent)',
          '--animation-shimmer-end': 'color-mix(in srgb, var(--foreground) 58%, transparent)',
          ...style
        } as CSSProperties
      }
      {...props}
    />
  )
}
