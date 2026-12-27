import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { CommandcodeAvatar } from './avatar'
import { CommandcodeDark } from './dark'
import { CommandcodeLight } from './light'

const Commandcode = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <CommandcodeLight {...props} className={className} />
  if (variant === 'dark') return <CommandcodeDark {...props} className={className} />
  return (
    <>
      <CommandcodeLight className={cn('dark:hidden', className)} {...props} />
      <CommandcodeDark className={cn('hidden dark:block', className)} {...props} />
    </>
  )
}

export const CommandcodeIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Commandcode, {
  Avatar: CommandcodeAvatar,
  colorPrimary: '#000000'
})

export default CommandcodeIcon
