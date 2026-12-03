import type { CompoundIcon, CompoundIconProps } from '../../types'
import { BrocodingAvatar } from './avatar'
import { BrocodingLight } from './light'

const Brocoding = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <BrocodingLight {...props} className={className} />
  return <BrocodingLight {...props} className={className} />
}

export const BrocodingIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Brocoding, {
  Avatar: BrocodingAvatar,
  colorPrimary: '#000000'
})

export default BrocodingIcon
