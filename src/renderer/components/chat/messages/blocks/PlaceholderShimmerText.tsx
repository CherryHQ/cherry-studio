import { use, type ComponentPropsWithoutRef } from 'react'

import { DisclosureScopeContext } from '../hooks/useMessageDisclosureState'

export function PlaceholderShimmerText({ className, ...props }: ComponentPropsWithoutRef<'span'>) {
  if (use(DisclosureScopeContext)) return <span className={className} {...props} />
  return (
    <span className={['animation-shimmer animation-shimmer-status', className].filter(Boolean).join(' ')} {...props} />
  )
}
