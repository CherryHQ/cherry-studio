import type { CompoundIcon, CompoundIconProps } from '@cherrystudio/ui/icons'
import appLogo from '@renderer/assets/images/logo.png'

import LogoAvatar from '../icons/LogoAvatar'

const CherryCloudAutoMark = ({ 'aria-label': label, className, style }: CompoundIconProps) => (
  <img src={appLogo} alt={label ?? ''} className={className} style={style} draggable={false} />
)

const CherryCloudAutoAvatar: CompoundIcon['Avatar'] = ({ size, shape = 'circle', className }) => (
  <LogoAvatar logo={appLogo} size={size} shape={shape} className={className} alt="" />
)

/** Cherry Cloud Auto has no model of its own, so it shows the official Cherry Studio app icon unaltered. */
export const CherryCloudAutoIcon: CompoundIcon = Object.assign(CherryCloudAutoMark, {
  Avatar: CherryCloudAutoAvatar,
  colorPrimary: '#ea5e5d'
})
