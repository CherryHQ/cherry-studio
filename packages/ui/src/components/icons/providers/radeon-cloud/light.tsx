import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
import { inlinePng } from './inline-png'
const RadeonCloudLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
    <image width={92} height={22} x={14} y={49} href={inlinePng} />
  </svg>
)
export { RadeonCloudLight }
export default RadeonCloudLight
