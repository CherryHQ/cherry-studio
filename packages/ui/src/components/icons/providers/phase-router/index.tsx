import type { CompoundIcon, CompoundIconProps } from '../../types'
import { PhaseRouterAvatar } from './avatar'
import { PhaseRouterLight } from './light'

const PhaseRouter = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <PhaseRouterLight {...props} className={className} />
  return <PhaseRouterLight {...props} className={className} />
}

export const PhaseRouterIcon: CompoundIcon = /*#__PURE__*/ Object.assign(PhaseRouter, {
  Avatar: PhaseRouterAvatar,
  colorPrimary: '#00040F'
})

export default PhaseRouterIcon
