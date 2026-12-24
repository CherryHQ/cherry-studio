import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { MossAvatar } from './avatar'
import { MossDark } from './dark'
import { MossLight } from './light'

const Moss = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <MossLight {...props} className={className} />
  if (variant === 'dark') return <MossDark {...props} className={className} />
  return (
    <>
      <MossLight className={cn('dark:hidden', className)} {...props} />
      <MossDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const MossIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Moss, {
  Avatar: MossAvatar,
  colorPrimary: '#041e2c'
})

export default MossIcon
