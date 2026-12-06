import type { CompoundIcon, CompoundIconProps } from '../../types'
import { MegabrainAvatar } from './avatar'
import { MegabrainLight } from './light'

const Megabrain = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <MegabrainLight {...props} className={className} />
  return <MegabrainLight {...props} className={className} />
}

export const MegabrainIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Megabrain, {
  Avatar: MegabrainAvatar,
  colorPrimary: '#0F172A'
})

export default MegabrainIcon
