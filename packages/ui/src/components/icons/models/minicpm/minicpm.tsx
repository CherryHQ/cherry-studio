import type { CompoundIcon, CompoundIconProps } from '../../types'
import { MinicpmAvatar } from './avatar'
import { MinicpmLight } from './light'

const Minicpm = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <MinicpmLight {...props} className={className} />
  return <MinicpmLight {...props} className={className} />
}

export const MinicpmIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Minicpm, {
  Avatar: MinicpmAvatar,
  colorPrimary: '#EDEEFF'
})

export default MinicpmIcon
