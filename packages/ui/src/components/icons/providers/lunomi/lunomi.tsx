import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { LunomiAvatar } from './avatar'
import { LunomiDark } from './dark'
import { LunomiLight } from './light'

const Lunomi = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <LunomiLight {...props} className={className} />
  if (variant === 'dark') return <LunomiDark {...props} className={className} />
  return (
    <>
      <LunomiLight className={cn('dark:hidden', className)} {...props} />
      <LunomiDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const LunomiIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Lunomi, {
  Avatar: LunomiAvatar,
  colorPrimary: '#111414'
})

export default LunomiIcon
