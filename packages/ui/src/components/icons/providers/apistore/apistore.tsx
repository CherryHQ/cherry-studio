import type { CompoundIcon, CompoundIconProps } from '../../types'
import { ApistoreAvatar } from './avatar'
import { ApistoreLight } from './light'

const Apistore = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <ApistoreLight {...props} className={className} />
  return <ApistoreLight {...props} className={className} />
}

export const ApistoreIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Apistore, {
  Avatar: ApistoreAvatar,
  colorPrimary: '#1662D9'
})

export default ApistoreIcon
