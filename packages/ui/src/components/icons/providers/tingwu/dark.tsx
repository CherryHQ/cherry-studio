import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
import { inlinePng } from './inline-png'
const TingwuDark: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="#24262B" d="M0 0H120V120H0z" />
    <image width={65} height={65} x={27.5} y={27.5} href={inlinePng} transform="matrix(1.5 0 0 1.5 -30 -29.5)" />
  </svg>
)
export { TingwuDark }
export default TingwuDark
