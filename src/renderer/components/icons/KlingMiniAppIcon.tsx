import type { CompoundIcon, CompoundIconProps } from '@cherrystudio/ui/icons'
import klingLogo from '@renderer/assets/images/apps/kling.png'

import LogoAvatar from './LogoAvatar'

const KlingMark = ({ 'aria-label': label, className, style }: CompoundIconProps) => (
  <img src={klingLogo} alt={label ?? ''} className={className} style={style} draggable={false} />
)

const KlingAvatar: CompoundIcon['Avatar'] = ({ size, shape = 'circle', className }) => (
  <LogoAvatar logo={klingLogo} size={size} shape={shape} className={className} alt="" />
)

export const KlingMiniAppIcon: CompoundIcon = Object.assign(KlingMark, {
  Avatar: KlingAvatar,
  colorPrimary: '#000000'
})
