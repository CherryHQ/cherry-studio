import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { HipsAvatar } from './avatar'
import { HipsDark } from './dark'
import { HipsLight } from './light'

const Hips = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <HipsLight {...props} className={className} />
  if (variant === 'dark') return <HipsDark {...props} className={className} />
  return (
    <>
      <HipsLight className={cn('dark:hidden', className)} {...props} />
      <HipsDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const HipsIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Hips, {
  Avatar: HipsAvatar,
  colorPrimary: '#000000'
})

export default HipsIcon
