import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { SidehopAvatar } from './avatar'
import { SidehopDark } from './dark'
import { SidehopLight } from './light'

const Sidehop = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <SidehopLight {...props} className={className} />
  if (variant === 'dark') return <SidehopDark {...props} className={className} />
  return (
    <>
      <SidehopLight className={cn('dark:hidden', className)} {...props} />
      <SidehopDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const SidehopIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Sidehop, {
  Avatar: SidehopAvatar,
  colorPrimary: '#111111'
})

export default SidehopIcon
