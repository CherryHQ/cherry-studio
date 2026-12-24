import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { ClodAvatar } from './avatar'
import { ClodDark } from './dark'
import { ClodLight } from './light'

const Clod = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <ClodLight {...props} className={className} />
  if (variant === 'dark') return <ClodDark {...props} className={className} />
  return (
    <>
      <ClodLight className={cn('dark:hidden', className)} {...props} />
      <ClodDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const ClodIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Clod, {
  Avatar: ClodAvatar,
  colorPrimary: '#14110D'
})

export default ClodIcon
