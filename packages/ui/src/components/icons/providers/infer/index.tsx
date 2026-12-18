import type { CompoundIcon, CompoundIconProps } from '../../types'
import { InferAvatar } from './avatar'
import { InferLight } from './light'

const Infer = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <InferLight {...props} className={className} />
  return <InferLight {...props} className={className} />
}

export const InferIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Infer, {
  Avatar: InferAvatar,
  colorPrimary: '#0D1410'
})

export default InferIcon
