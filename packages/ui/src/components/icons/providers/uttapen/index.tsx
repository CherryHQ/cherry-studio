import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { UttapenAvatar } from './avatar'
import { UttapenDark } from './dark'
import { UttapenLight } from './light'

const Uttapen = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <UttapenLight {...props} className={className} />
  if (variant === 'dark') return <UttapenDark {...props} className={className} />
  return (
    <>
      <UttapenLight className={cn('dark:hidden', className)} {...props} />
      <UttapenDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const UttapenIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Uttapen, {
  Avatar: UttapenAvatar,
  colorPrimary: '#1A1D29'
})

export default UttapenIcon
