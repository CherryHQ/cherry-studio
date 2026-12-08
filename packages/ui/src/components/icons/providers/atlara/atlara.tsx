import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { AtlaraAvatar } from './avatar'
import { AtlaraDark } from './dark'
import { AtlaraLight } from './light'

const Atlara = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <AtlaraLight {...props} className={className} />
  if (variant === 'dark') return <AtlaraDark {...props} className={className} />
  return (
    <>
      <AtlaraLight className={cn('dark:hidden', className)} {...props} />
      <AtlaraDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const AtlaraIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Atlara, {
  Avatar: AtlaraAvatar,
  colorPrimary: '#0D28F2'
})

export default AtlaraIcon
