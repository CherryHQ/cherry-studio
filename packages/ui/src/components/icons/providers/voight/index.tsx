import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { VoightAvatar } from './avatar'
import { VoightDark } from './dark'
import { VoightLight } from './light'

const Voight = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <VoightLight {...props} className={className} />
  if (variant === 'dark') return <VoightDark {...props} className={className} />
  return (
    <>
      <VoightLight className={cn('dark:hidden', className)} {...props} />
      <VoightDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const VoightIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Voight, {
  Avatar: VoightAvatar,
  colorPrimary: '#000000'
})

export default VoightIcon
