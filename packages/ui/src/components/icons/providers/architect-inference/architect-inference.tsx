import type { CompoundIcon, CompoundIconProps } from '../../types'
import { ArchitectInferenceAvatar } from './avatar'
import { ArchitectInferenceLight } from './light'

const ArchitectInference = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <ArchitectInferenceLight {...props} className={className} />
  return <ArchitectInferenceLight {...props} className={className} />
}

export const ArchitectInferenceIcon: CompoundIcon = /*#__PURE__*/ Object.assign(ArchitectInference, {
  Avatar: ArchitectInferenceAvatar,
  colorPrimary: '#2C4170'
})

export default ArchitectInferenceIcon
