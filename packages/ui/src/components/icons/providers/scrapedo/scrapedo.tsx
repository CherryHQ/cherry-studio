import type { CompoundIcon, CompoundIconProps } from '../../types'
import { ScrapedoAvatar } from './avatar'
import { ScrapedoLight } from './light'

const Scrapedo = ({ variant, className, ...props }: CompoundIconProps) => {
  if (variant === 'light') return <ScrapedoLight {...props} className={className} />
  return <ScrapedoLight {...props} className={className} />
}

export const ScrapedoIcon: CompoundIcon = /*#__PURE__*/ Object.assign(Scrapedo, {
  Avatar: ScrapedoAvatar,
  colorPrimary: '#F9D94A'
})

export default ScrapedoIcon
