import type { CompoundIcon, CompoundIconProps } from '../../types'
import { CysuoAvatar } from './avatar'
import { CysuoLight } from './light'

const Cysuo = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <CysuoLight {...props} className={className} />
  return <CysuoLight {...props} className={className} />
}

export const CysuoIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Cysuo, {
  Avatar: CysuoAvatar,
  colorPrimary: '#DCC1FF'
})

export default CysuoIcon
