import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { XinduAvatar } from './avatar'
import { XinduDark } from './dark'
import { XinduLight } from './light'

const Xindu = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <XinduLight {...props} className={className} />
  if (variant === 'dark') return <XinduDark {...props} className={className} />
  return (
    <>
      <XinduLight className={cn('dark:hidden', className)} {...props} />
      <XinduDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const XinduIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Xindu, {
  Avatar: XinduAvatar,
  colorPrimary: '#1E242B'
})

export default XinduIcon
