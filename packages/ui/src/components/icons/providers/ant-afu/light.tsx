import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
import { inlinePng } from './inline-png'
const AntAfuLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
    <image
      width={65}
      height={65}
      x={27.5}
      y={27.5}
      href={inlinePng}
      style={{
        mixBlendMode: 'multiply'
      }}
      transform="matrix(1.83673 0 0 1.83673 -50.204 -50.204)"
    />
  </svg>
)
export { AntAfuLight }
export default AntAfuLight
