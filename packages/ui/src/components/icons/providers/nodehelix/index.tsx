import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { NodehelixAvatar } from './avatar'
import { NodehelixDark } from './dark'
import { NodehelixLight } from './light'

const Nodehelix = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <NodehelixLight {...props} className={className} />
  if (variant === 'dark') return <NodehelixDark {...props} className={className} />
  return (
    <>
      <NodehelixLight className={cn('dark:hidden', className)} {...props} />
      <NodehelixDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const NodehelixIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Nodehelix, {
  Avatar: NodehelixAvatar,
  colorPrimary: '#0D9488'
})

export default NodehelixIcon
