import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { XapikeyAvatar } from './avatar'
import { XapikeyDark } from './dark'
import { XapikeyLight } from './light'

const Xapikey = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <XapikeyLight {...props} className={className} />
  if (variant === 'dark') return <XapikeyDark {...props} className={className} />
  return (
    <>
      <XapikeyLight className={cn('dark:hidden', className)} {...props} />
      <XapikeyDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const XapikeyIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Xapikey, {
  Avatar: XapikeyAvatar,
  colorPrimary: '#0A74FF'
})

export default XapikeyIcon
