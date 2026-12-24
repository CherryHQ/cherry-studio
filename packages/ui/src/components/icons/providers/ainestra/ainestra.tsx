import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { AinestraAvatar } from './avatar'
import { AinestraLight } from './light'

const Ainestra = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <AinestraLight {...props} className={cn('text-foreground', className)} />
  return <AinestraLight {...props} className={cn('text-foreground', className)} />
}

export const AinestraIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Ainestra, {
  Avatar: AinestraAvatar,
  colorPrimary: '#000000'
})

export default AinestraIcon
