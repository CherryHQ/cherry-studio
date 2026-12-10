import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { XiuaiAvatar } from './avatar'
import { XiuaiDark } from './dark'
import { XiuaiLight } from './light'

const Xiuai = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <XiuaiLight {...props} className={className} />
  if (variant === 'dark') return <XiuaiDark {...props} className={className} />
  return (
    <>
      <XiuaiLight className={cn('dark:hidden', className)} {...props} />
      <XiuaiDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const XiuaiIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Xiuai, {
  Avatar: XiuaiAvatar,
  colorPrimary: '#1C1E24'
})

export default XiuaiIcon
