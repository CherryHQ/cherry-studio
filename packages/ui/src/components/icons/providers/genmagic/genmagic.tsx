import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { GenmagicAvatar } from './avatar'
import { GenmagicDark } from './dark'
import { GenmagicLight } from './light'

const Genmagic = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <GenmagicLight {...props} className={className} />
  if (variant === 'dark') return <GenmagicDark {...props} className={className} />
  return (
    <>
      <GenmagicLight className={cn('dark:hidden', className)} {...props} />
      <GenmagicDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const GenmagicIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Genmagic, {
  Avatar: GenmagicAvatar,
  colorPrimary: '#1D74F5'
})

export default GenmagicIcon
