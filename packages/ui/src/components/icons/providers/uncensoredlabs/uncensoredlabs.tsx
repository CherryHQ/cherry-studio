import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { UncensoredlabsAvatar } from './avatar'
import { UncensoredlabsDark } from './dark'
import { UncensoredlabsLight } from './light'

const Uncensoredlabs = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <UncensoredlabsLight {...props} className={className} />
  if (variant === 'dark') return <UncensoredlabsDark {...props} className={className} />
  return (
    <>
      <UncensoredlabsLight className={cn('dark:hidden', className)} {...props} />
      <UncensoredlabsDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const UncensoredlabsIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Uncensoredlabs, {
  Avatar: UncensoredlabsAvatar,
  colorPrimary: '#080808'
})

export default UncensoredlabsIcon
