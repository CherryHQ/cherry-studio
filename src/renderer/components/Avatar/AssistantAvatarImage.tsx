import { isValidElement, type ReactNode, useState } from 'react'

import { parseCherryIpAvatar } from '@shared/avatar/cherryIpPresets'

import { CherryIpAvatar, type CherryIpState } from './CherryIpAvatar'

function extractCherryPresetFromFallback(fallback: ReactNode) {
  if (!isValidElement(fallback)) return undefined
  const props = fallback.props as { emoji?: unknown; children?: unknown } | undefined
  if (typeof props?.emoji === 'string') return parseCherryIpAvatar(props.emoji)
  if (typeof props?.children === 'string') return parseCherryIpAvatar(props.children)
  return undefined
}

export function AssistantAvatarImage({
  src,
  fallback,
  alt,
  className,
  size,
  cherryState = 'idle',
  animated = true
}: {
  src?: string
  fallback: ReactNode
  alt: string
  className?: string
  size?: number
  cherryState?: CherryIpState
  animated?: boolean
}) {
  const [failedSrc, setFailedSrc] = useState<string>()

  const srcPreset = parseCherryIpAvatar(src)
  if (srcPreset) {
    return (
      <CherryIpAvatar
        outfit={srcPreset}
        state={cherryState}
        size={size ?? '100%'}
        shape={className?.includes('rounded-full') ? 'circle' : 'square'}
        animated={animated}
        className={className}
      />
    )
  }

  if (src && src !== failedSrc) {
    return (
      <img
        src={src}
        alt={alt}
        className={className}
        style={size ? { width: size, height: size } : undefined}
        onError={() => setFailedSrc(src)}
      />
    )
  }

  const fallbackPreset = extractCherryPresetFromFallback(fallback)
  if (fallbackPreset) {
    return (
      <CherryIpAvatar
        outfit={fallbackPreset}
        state={cherryState}
        size={size ?? '100%'}
        shape={className?.includes('rounded-full') ? 'circle' : 'square'}
        animated={animated}
        className={className}
      />
    )
  }

  return <>{fallback}</>
}
