import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { VutoAvatar } from './avatar'
import { VutoDark } from './dark'
import { VutoLight } from './light'

const Vuto = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <VutoLight {...props} className={className} />
  if (variant === 'dark') return <VutoDark {...props} className={className} />
  return (
    <>
      <VutoLight className={cn('dark:hidden', className)} {...props} />
      <VutoDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const VutoIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Vuto, {
  Avatar: VutoAvatar,
  colorPrimary: '#6D28D9'
})

export default VutoIcon
