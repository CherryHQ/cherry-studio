import type { CompoundIcon, CompoundIconProps } from '../../types'
import { AutomAvatar } from './avatar'
import { AutomLight } from './light'

const Autom = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <AutomLight {...props} className={className} />
  return <AutomLight {...props} className={className} />
}

export const AutomIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Autom, {
  Avatar: AutomAvatar,
  colorPrimary: '#3E73ED'
})

export default AutomIcon
