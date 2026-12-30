import { type ComponentPropsWithRef, type ReactNode, use, useCallback } from 'react'

import { observeVisibleAnimation } from '@renderer/utils/visibleAnimation'

import { DisclosureScopeContext } from '../hooks/useMessageDisclosureState'

function extractPlainText(node: ReactNode): string | null {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (node == null || typeof node === 'boolean') return ''
  if (Array.isArray(node)) {
    let text = ''
    for (const child of node) {
      const part = extractPlainText(child)
      if (part === null) return null
      text += part
    }
    return text
  }
  return null
}

export function PlaceholderShimmerText({ className, children, ref, ...props }: ComponentPropsWithRef<'span'>) {
  const inDisclosureScope = use(DisclosureScopeContext)
  const shimmerText = inDisclosureScope ? null : extractPlainText(children)
  const mergedRef = useCallback(
    (node: HTMLSpanElement | null) => {
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
      return shimmerText ? observeVisibleAnimation(node) : undefined
    },
    [ref, shimmerText]
  )

  if (inDisclosureScope) {
    return (
      <span ref={ref} className={className} {...props}>
        {children}
      </span>
    )
  }

  if (!shimmerText) {
    return (
      <span
        ref={ref}
        className={['animation-shimmer animation-shimmer-status', className].filter(Boolean).join(' ')}
        {...props}>
        {children}
      </span>
    )
  }

  return (
    <span
      ref={mergedRef}
      className={['animation-shimmer animation-shimmer-composited animation-shimmer-status', className]
        .filter(Boolean)
        .join(' ')}
      {...props}>
      {children}
      <span aria-hidden="true" className="animation-shimmer-focus">
        <span className="animation-shimmer-counter">
          <span className="animation-shimmer-aligned" data-shimmer-text={shimmerText} />
        </span>
      </span>
    </span>
  )
}
