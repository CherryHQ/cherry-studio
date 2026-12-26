import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { NeuroroutersAvatar } from './avatar'
import { NeuroroutersLight } from './light'

const Neurorouters = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <NeuroroutersLight {...props} className={cn('text-foreground', className)} />
  return <NeuroroutersLight {...props} className={cn('text-foreground', className)} />
}

export const NeuroroutersIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Neurorouters, {
  Avatar: NeuroroutersAvatar,
  colorPrimary: '#000000'
})

export default NeuroroutersIcon
