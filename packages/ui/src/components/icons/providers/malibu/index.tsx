import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { MalibuAvatar } from './avatar'
import { MalibuDark } from './dark'
import { MalibuLight } from './light'

const Malibu = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <MalibuLight {...props} className={className} />
  if (variant === 'dark') return <MalibuDark {...props} className={className} />
  return (
    <>
      <MalibuLight className={cn('dark:hidden', className)} {...props} />
      <MalibuDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const MalibuIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Malibu, {
  Avatar: MalibuAvatar,
  colorPrimary: '#0F373D'
})

export default MalibuIcon
