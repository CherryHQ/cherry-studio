import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const MorseLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="-12 -12 24 24" width="1em" height="1em" {...props}>
    <path fill="#1A1D23" d="M-0.8 -12C-0.8 -7 -5.8 -2 -10.8 -2C-5.8 -2 -0.8 3 -0.8 8Z" />
    <path fill="#1A1D23" d="M0.8 -8C0.8 -3 5.8 2 10.8 2C5.8 2 0.8 7 0.8 12Z" />
  </svg>
)
export { MorseLight }
export default MorseLight
