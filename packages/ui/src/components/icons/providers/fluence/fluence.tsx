import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { FluenceAvatar } from './avatar'
import { FluenceDark } from './dark'
import { FluenceLight } from './light'

const Fluence = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <FluenceLight {...props} className={className} />
  if (variant === 'dark') return <FluenceDark {...props} className={className} />
  return (
    <>
      <FluenceLight className={cn('dark:hidden', className)} {...props} />
      <FluenceDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const FluenceIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Fluence, {
  Avatar: FluenceAvatar,
  colorPrimary: '#000000'
})

export default FluenceIcon
