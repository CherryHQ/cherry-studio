import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { OpenrelayAvatar } from './avatar'
import { OpenrelayDark } from './dark'
import { OpenrelayLight } from './light'

const Openrelay = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <OpenrelayLight {...props} className={className} />
  if (variant === 'dark') return <OpenrelayDark {...props} className={className} />
  return (
    <>
      <OpenrelayLight className={cn('dark:hidden', className)} {...props} />
      <OpenrelayDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const OpenrelayIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Openrelay, {
  Avatar: OpenrelayAvatar,
  colorPrimary: '#000000'
})

export default OpenrelayIcon
