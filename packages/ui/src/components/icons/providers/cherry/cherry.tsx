import type { CompoundIcon, CompoundIconProps } from '../../types'
import { CherryAvatar } from './avatar'
import { CherryLight } from './light'

const Cherry = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <CherryLight {...props} className={className} />
  return <CherryLight {...props} className={className} />
}

export const CherryIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Cherry, {
  Avatar: CherryAvatar,
  colorPrimary: '#ea5e5d'
})

export default CherryIcon
