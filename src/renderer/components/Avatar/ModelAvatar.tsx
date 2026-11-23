import { first } from 'es-toolkit/compat'
import type { FC, ReactNode } from 'react'

import { Avatar, AvatarFallback } from '@cherrystudio/ui'
import { useIcon } from '@cherrystudio/ui/icons'
import { getModelLogoRef } from '@renderer/utils/model'
import { cn } from '@renderer/utils/style'

/**
 * Structural minimum the avatar needs. `getModelLogoRef` is shape-agnostic
 * (accepts both v1 `provider` and v2 `providerId`), so this component works
 * with either Model shape — no v1 `@renderer/types` dependency.
 */
interface AvatarModel {
  id: string
  name: string
  provider?: string
  providerId?: string
}

interface Props {
  model?: AvatarModel
  size: number
  className?: string
  fallback?: ReactNode
}

const ModelAvatar: FC<Props> = ({ model, size, className, fallback }) => {
  const Icon = useIcon(getModelLogoRef(model))

  if (Icon) {
    return <Icon.Avatar size={size} className={className} />
  }

  return (
    fallback ?? (
      <Avatar
        className={cn('flex items-center justify-center rounded-lg', className)}
        style={{ width: size, height: size }}>
        <AvatarFallback className="rounded-lg">{first(model?.name)}</AvatarFallback>
      </Avatar>
    )
  )
}

export default ModelAvatar
