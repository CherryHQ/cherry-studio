import type { CompoundIcon, CompoundIconProps } from '../../types'
import { SteadyrouterAvatar } from './avatar'
import { SteadyrouterLight } from './light'

const Steadyrouter = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <SteadyrouterLight {...props} className={className} />
  return <SteadyrouterLight {...props} className={className} />
}

export const SteadyrouterIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Steadyrouter, {
  Avatar: SteadyrouterAvatar,
  colorPrimary: '#0f766e'
})

export default SteadyrouterIcon
