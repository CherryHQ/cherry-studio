import type { CompoundIcon, CompoundIconProps } from '../../types'
import { TinyFishAvatar } from './avatar'
import { TinyFishLight } from './light'

const TinyFish = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <TinyFishLight {...props} className={className} />
  return <TinyFishLight {...props} className={className} />
}

export const TinyFishIcon: CompoundIcon = /*#__PURE__*/ Object.assign(TinyFish, {
  Avatar: TinyFishAvatar,
  colorPrimary: '#FF6700'
})

export default TinyFishIcon
