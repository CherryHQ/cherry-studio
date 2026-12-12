import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { AmdTokenlabAvatar } from './avatar'
import { AmdTokenlabDark } from './dark'
import { AmdTokenlabLight } from './light'

const AmdTokenlab = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <AmdTokenlabLight {...props} className={className} />
  if (variant === 'dark') return <AmdTokenlabDark {...props} className={className} />
  return (
    <>
      <AmdTokenlabLight className={cn('dark:hidden', className)} {...props} />
      <AmdTokenlabDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const AmdTokenlabIcon: CompoundIcon = /*#__PURE__*/ Object.assign(AmdTokenlab, {
  Avatar: AmdTokenlabAvatar,
  colorPrimary: '#000000'
})

export default AmdTokenlabIcon
