import { Terminal } from 'lucide-react'

import { Avatar } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import { resolveLocalAgentIconId } from '@shared/data/presets/localAgents'
import { LOCAL_AGENT_TERMINAL_SCALE } from '@shared/utils/cliIconArtwork'

import { CliIcon } from './CliIcon'
import { SETTINGS_LIST_ICON_FRAME_CLASS } from './iconDisplayConfig'

export function LocalAgentIcon({
  presetId,
  cliId,
  size = 20,
  glyphSize,
  variant = 'avatar',
  className
}: {
  presetId?: string
  cliId?: string
  size?: number
  glyphSize?: number
  variant?: 'avatar' | 'card'
  className?: string
}) {
  const iconId = cliId ?? resolveLocalAgentIconId(presetId)
  if (iconId) {
    return (
      <CliIcon
        id={iconId}
        size={size}
        glyphSize={glyphSize}
        shape="circle"
        variant={variant === 'card' ? 'card' : 'tile'}
        className={className}
      />
    )
  }

  return (
    <Avatar
      className={cn(
        'items-center justify-center text-foreground',
        variant === 'card' ? cn(SETTINGS_LIST_ICON_FRAME_CLASS, 'bg-background') : 'rounded-full bg-muted',
        className
      )}
      style={{ width: size, height: size }}>
      <Terminal size={glyphSize ?? size * LOCAL_AGENT_TERMINAL_SCALE} />
    </Avatar>
  )
}
