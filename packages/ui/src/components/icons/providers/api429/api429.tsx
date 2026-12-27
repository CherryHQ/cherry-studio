import { cn } from '../../../../lib/utils'
import type { CompoundIcon, CompoundIconProps } from '../../types'
import { Api429Avatar } from './avatar'
import { Api429Light } from './light'

const Api429 = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <Api429Light {...props} className={cn('text-foreground', className)} />
  return <Api429Light {...props} className={cn('text-foreground', className)} />
}

export const Api429Icon: CompoundIcon = /*#__PURE__*/ Object.assign(Api429, {
  Avatar: Api429Avatar,
  colorPrimary: '#000000'
})

export default Api429Icon
