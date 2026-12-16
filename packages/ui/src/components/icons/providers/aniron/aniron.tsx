import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { AnironAvatar } from './avatar'
import { AnironDark } from './dark'
import { AnironLight } from './light'

const Aniron = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <AnironLight {...props} className={className} />
  if (variant === 'dark') return <AnironDark {...props} className={className} />
  return (
    <>
      <AnironLight className={cn('dark:hidden', className)} {...props} />
      <AnironDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const AnironIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Aniron, {
  Avatar: AnironAvatar,
  colorPrimary: '#171717'
})

export default AnironIcon
