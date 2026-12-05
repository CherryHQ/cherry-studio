import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { IteracomputeAvatar } from './avatar'
import { IteracomputeDark } from './dark'
import { IteracomputeLight } from './light'

const Iteracompute = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <IteracomputeLight {...props} className={className} />
  if (variant === 'dark') return <IteracomputeDark {...props} className={className} />
  return (
    <>
      <IteracomputeLight className={cn('dark:hidden', className)} {...props} />
      <IteracomputeDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const IteracomputeIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Iteracompute, {
  Avatar: IteracomputeAvatar,
  colorPrimary: '#087DFF'
})

export default IteracomputeIcon
