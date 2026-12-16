import type { CompoundIcon, CompoundIconProps } from '../../types'
import { ShenkongduAvatar } from './avatar'
import { ShenkongduLight } from './light'

const Shenkongdu = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <ShenkongduLight {...props} className={className} />
  return <ShenkongduLight {...props} className={className} />
}

export const ShenkongduIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Shenkongdu, {
  Avatar: ShenkongduAvatar,
  colorPrimary: '#0F6A5C'
})

export default ShenkongduIcon
