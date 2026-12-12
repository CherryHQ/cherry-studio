import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { GmicloudAvatar } from './avatar'
import { GmicloudDark } from './dark'
import { GmicloudLight } from './light'

const Gmicloud = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <GmicloudLight {...props} className={className} />
  if (variant === 'dark') return <GmicloudDark {...props} className={className} />
  return (
    <>
      <GmicloudLight className={cn('dark:hidden', className)} {...props} />
      <GmicloudDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const GmicloudIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Gmicloud, {
  Avatar: GmicloudAvatar,
  colorPrimary: '#000000'
})

export default GmicloudIcon
