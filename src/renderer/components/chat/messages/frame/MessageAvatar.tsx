import type { ComponentPropsWithoutRef, CSSProperties, ReactNode } from 'react'

import { Avatar, AvatarFallback, AvatarImage, EmojiIcon } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { CherryIpAvatar, type CherryIpState } from '@renderer/components/Avatar/CherryIpAvatar'
import { isEmoji } from '@renderer/utils/naming'
import { parseCherryIpAvatarSpec } from '@shared/utils/cherryIpAvatar'

export const MESSAGE_AVATAR_SIZE = 36
export const MESSAGE_AVATAR_CONTAINER_CLASS =
  'message-avatar flex size-[36px] shrink-0 items-center justify-center overflow-hidden rounded-full p-0'
export const MESSAGE_AVATAR_INNER_CLASS = 'size-full rounded-full p-0'
export const MESSAGE_AVATAR_IMAGE_CLASS = 'size-full object-cover p-0'
export const MESSAGE_AVATAR_FALLBACK_CLASS = 'size-full rounded-full p-0'
export const MESSAGE_MODEL_AVATAR_ICON_CLASS = 'size-full'

export const MessageAvatarFrame = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={cn(MESSAGE_AVATAR_CONTAINER_CLASS, className)} {...props} />
)

interface MessageAvatarProps extends ComponentPropsWithoutRef<'div'> {
  avatar?: string
  cherryState?: CherryIpState
  animated?: boolean
  fallback?: ReactNode
  fallbackAvatarStyle?: CSSProperties
}

const MessageAvatar = ({
  avatar = '',
  cherryState = 'idle',
  animated = false,
  fallback,
  fallbackAvatarStyle,
  className,
  onClick,
  ...props
}: MessageAvatarProps) => {
  const clickable = !!onClick
  const fallbackCherrySpec = typeof fallback === 'string' ? parseCherryIpAvatarSpec(fallback) : undefined
  const cherrySpec = avatar ? parseCherryIpAvatarSpec(avatar) : fallbackCherrySpec

  return (
    <MessageAvatarFrame
      className={cn(clickable && 'cursor-pointer', cherrySpec && 'overflow-visible rounded-none', className)}
      onClick={onClick}
      {...props}>
      {cherrySpec ? (
        <CherryIpAvatar
          outfit={cherrySpec.outfit}
          color={cherrySpec.color}
          state={cherryState}
          size={MESSAGE_AVATAR_SIZE}
          shape="square"
          animated={animated}
        />
      ) : isEmoji(avatar) ? (
        <EmojiIcon emoji={avatar} size={MESSAGE_AVATAR_SIZE} />
      ) : (
        <Avatar className={MESSAGE_AVATAR_INNER_CLASS} style={!avatar ? fallbackAvatarStyle : undefined}>
          {avatar && <AvatarImage className={MESSAGE_AVATAR_IMAGE_CLASS} src={avatar} />}
          {fallback !== undefined && (
            <AvatarFallback className={MESSAGE_AVATAR_FALLBACK_CLASS}>
              {fallbackCherrySpec ? (
                <CherryIpAvatar
                  outfit={fallbackCherrySpec.outfit}
                  color={fallbackCherrySpec.color}
                  state={cherryState}
                  size={MESSAGE_AVATAR_SIZE}
                  shape="square"
                  animated={false}
                />
              ) : (
                fallback
              )}
            </AvatarFallback>
          )}
        </Avatar>
      )}
    </MessageAvatarFrame>
  )
}

export default MessageAvatar
