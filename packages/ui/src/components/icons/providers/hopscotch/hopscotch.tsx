import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { HopscotchAvatar } from './avatar'
import { HopscotchDark } from './dark'
import { HopscotchLight } from './light'

const Hopscotch = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <HopscotchLight {...props} className={className} />
  if (variant === 'dark') return <HopscotchDark {...props} className={className} />
  return (
    <>
      <HopscotchLight className={cn('dark:hidden', className)} {...props} />
      <HopscotchDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const HopscotchIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Hopscotch, {
  Avatar: HopscotchAvatar,
  colorPrimary: '#111110'
})

export default HopscotchIcon
