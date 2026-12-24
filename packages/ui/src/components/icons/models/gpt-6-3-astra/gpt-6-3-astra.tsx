import type { CompoundIcon, CompoundIconProps } from '../../types'
import { Gpt63AstraAvatar } from './avatar'
import { Gpt63AstraLight } from './light'

const Gpt63Astra = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <Gpt63AstraLight {...props} className={className} />
  return <Gpt63AstraLight {...props} className={className} />
}

export const Gpt63AstraIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Gpt63Astra, {
  Avatar: Gpt63AstraAvatar,
  colorPrimary: '#01162B'
})

export default Gpt63AstraIcon
