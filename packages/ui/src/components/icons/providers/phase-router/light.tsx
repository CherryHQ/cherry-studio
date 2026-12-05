import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const PhaseRouterLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="#00040F" d="M0 0H120V120H0z" />
    <circle cx={60} cy={60} r={31.875} stroke="#4DA3FF" strokeWidth={5.625} opacity={0.45} />
    <circle cx={60} cy={60} r={16.875} fill="#4DA3FF" />
  </svg>
)
export { PhaseRouterLight }
export default PhaseRouterLight
