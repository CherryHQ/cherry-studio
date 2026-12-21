import type { CompoundIcon, CompoundIconProps } from '../../types'
import { SafesliceAvatar } from './avatar'
import { SafesliceLight } from './light'

const Safeslice = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <SafesliceLight {...props} className={className} />
  return <SafesliceLight {...props} className={className} />
}

export const SafesliceIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Safeslice, {
  Avatar: SafesliceAvatar,
  colorPrimary: '#09090b'
})

export default SafesliceIcon
