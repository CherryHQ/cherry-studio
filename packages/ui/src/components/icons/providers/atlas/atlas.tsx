import type { CompoundIcon, CompoundIconProps } from '../../types'
import { AtlasAvatar } from './avatar'
import { AtlasLight } from './light'

const Atlas = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <AtlasLight {...props} className={className} />
  return <AtlasLight {...props} className={className} />
}

export const AtlasIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Atlas, {
  Avatar: AtlasAvatar,
  colorPrimary: '#BE9DF8'
})

export default AtlasIcon
