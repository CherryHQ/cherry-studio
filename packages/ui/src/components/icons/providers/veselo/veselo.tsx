import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { VeseloAvatar } from './avatar'
import { VeseloDark } from './dark'
import { VeseloLight } from './light'

const Veselo = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <VeseloLight {...props} className={className} />
  if (variant === 'dark') return <VeseloDark {...props} className={className} />
  return (
    <>
      <VeseloLight className={cn('dark:hidden', className)} {...props} />
      <VeseloDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const VeseloIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Veselo, {
  Avatar: VeseloAvatar,
  colorPrimary: '#171717'
})

export default VeseloIcon
