import type { CompoundIcon, CompoundIconProps } from '../../types'
import { FlatkeyAvatar } from './avatar'
import { FlatkeyLight } from './light'

const Flatkey = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <FlatkeyLight {...props} className={className} />
  return <FlatkeyLight {...props} className={className} />
}

export const FlatkeyIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Flatkey, {
  Avatar: FlatkeyAvatar,
  colorPrimary: '#6D28D9'
})

export default FlatkeyIcon
