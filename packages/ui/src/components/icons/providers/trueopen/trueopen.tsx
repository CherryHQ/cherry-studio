import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { TrueopenAvatar } from './avatar'
import { TrueopenDark } from './dark'
import { TrueopenLight } from './light'

const Trueopen = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <TrueopenLight {...props} className={className} />
  if (variant === 'dark') return <TrueopenDark {...props} className={className} />
  return (
    <>
      <TrueopenLight className={cn('dark:hidden', className)} {...props} />
      <TrueopenDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const TrueopenIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Trueopen, {
  Avatar: TrueopenAvatar,
  colorPrimary: '#388BFF'
})

export default TrueopenIcon
