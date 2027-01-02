import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { TeapotRouterAvatar } from './avatar'
import { TeapotRouterDark } from './dark'
import { TeapotRouterLight } from './light'

const TeapotRouter = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <TeapotRouterLight {...props} className={className} />
  if (variant === 'dark') return <TeapotRouterDark {...props} className={className} />
  return (
    <>
      <TeapotRouterLight className={cn('dark:hidden', className)} {...props} />
      <TeapotRouterDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const TeapotRouterIcon: CompoundIcon = /*#__PURE__*/ Object.assign(TeapotRouter, {
  Avatar: TeapotRouterAvatar,
  colorPrimary: '#294338'
})

export default TeapotRouterIcon
