import type { CompoundIcon, CompoundIconProps } from '../../types'
import { AesotericAvatar } from './avatar'
import { AesotericLight } from './light'

const Aesoteric = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <AesotericLight {...props} className={className} />
  return <AesotericLight {...props} className={className} />
}

export const AesotericIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Aesoteric, {
  Avatar: AesotericAvatar,
  colorPrimary: '#FA341A'
})

export default AesotericIcon
