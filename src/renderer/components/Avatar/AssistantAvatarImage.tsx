import { isValidElement, type ReactNode, useState } from 'react'

import { EmojiIcon } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { isEmoji } from '@renderer/utils/naming'
import { parseCherryIpAvatarSpec } from '@shared/utils/cherryIpAvatar'

import { CherryIpAvatar, type CherryIpState } from './CherryIpAvatar'

function extractCherryPresetFromFallback(fallback: ReactNode) {
  if (typeof fallback === 'string') return parseCherryIpAvatarSpec(fallback)
  if (!isValidElement(fallback)) return undefined
  const props = fallback.props as { emoji?: unknown; children?: unknown } | undefined
  if (typeof props?.emoji === 'string') return parseCherryIpAvatarSpec(props.emoji)
  if (typeof props?.children === 'string') return parseCherryIpAvatarSpec(props.children)
  return undefined
}

/** Compact icons stay still in tabs, menus and notifications. Without `size` they fill their parent. */
export function AvatarGlyph({ emoji, size, className }: { emoji: string; size?: number; className?: string }) {
  const spec = parseCherryIpAvatarSpec(emoji)
  return spec ? (
    <CherryIpAvatar {...spec} size={size} animated={false} className={className} />
  ) : (
    <EmojiIcon emoji={emoji} size={size} fluid={size === undefined} className={className} />
  )
}

/** Renders an Agent's resolved display avatar: image URL, emoji, or Cherry IP preset. */
export function AgentAvatarGlyph({
  avatar,
  size,
  className,
  alt = ''
}: {
  avatar?: string
  size: number
  className?: string
  alt?: string
}) {
  const [failedAvatar, setFailedAvatar] = useState<string>()
  if (!avatar || avatar === failedAvatar) return null
  if (parseCherryIpAvatarSpec(avatar) || isEmoji(avatar)) {
    return <AvatarGlyph emoji={avatar} size={size} className={className} />
  }
  return (
    <img
      src={avatar}
      alt={alt}
      draggable={false}
      className={cn('shrink-0 rounded-full object-cover', className)}
      style={{ width: size, height: size }}
      onError={() => setFailedAvatar(avatar)}
    />
  )
}

export function AssistantAvatarImage({
  src,
  fallback,
  alt,
  className,
  size,
  cherryState = 'idle',
  animated = false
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

  const srcSpec = parseCherryIpAvatarSpec(src)
  if (src && !srcSpec && src !== failedSrc) {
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

  const spec = srcSpec ?? extractCherryPresetFromFallback(fallback)
  if (spec) {
    return (
      <CherryIpAvatar
        {...spec}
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
