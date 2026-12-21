import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const SafesliceLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
    <g transform="translate(18 18)scale(2.625)">
      <rect width={32} height={32} fill="#09090b" stroke="#27272a" strokeWidth={1.5} rx={7} />
      <path stroke="#52525b" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M7.5 7.5V24.5H24.5" />
      <path stroke="#f4f4f5" strokeLinecap="round" strokeWidth={2} d="M9 22Q10 11.5 22 10" />
      <circle cx={12.75} cy={13.75} r={3} fill="#b9f53d" />
    </g>
  </svg>
)
export { SafesliceLight }
export default SafesliceLight
