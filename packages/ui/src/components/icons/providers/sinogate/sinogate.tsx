import type { CompoundIcon, CompoundIconProps } from '../../types'
import { SinogateAvatar } from './avatar'
import { SinogateLight } from './light'

const Sinogate = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <SinogateLight {...props} className={className} />
  return <SinogateLight {...props} className={className} />
}

export const SinogateIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Sinogate, {
  Avatar: SinogateAvatar,
  colorPrimary: '#0F6A5C'
})

export default SinogateIcon
