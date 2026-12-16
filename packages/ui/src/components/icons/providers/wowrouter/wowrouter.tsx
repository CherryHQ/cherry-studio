import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { WowrouterAvatar } from './avatar'
import { WowrouterDark } from './dark'
import { WowrouterLight } from './light'

const Wowrouter = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <WowrouterLight {...props} className={className} />
  if (variant === 'dark') return <WowrouterDark {...props} className={className} />
  return (
    <>
      <WowrouterLight className={cn('dark:hidden', className)} {...props} />
      <WowrouterDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const WowrouterIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Wowrouter, {
  Avatar: WowrouterAvatar,
  colorPrimary: '#000000'
})

export default WowrouterIcon
