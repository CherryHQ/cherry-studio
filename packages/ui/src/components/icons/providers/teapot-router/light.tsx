import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const TeapotRouterLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
    <g transform="translate(18 18)scale(1.3125)">
      <circle cx={32} cy={32} r={31} fill="#B96D51" />
      <path
        fill="#294338"
        d="M32 17c-6.8 0-11.4 4.4-11.4 10.3 0 3.8 1.9 6.7 5.5 8.6-4.1 2.6-6.3 6.8-6.3 12.1 0 8 5.1 12.8 12.2 12.8s12.2-4.8 12.2-12.8c0-5.3-2.2-9.5-6.3-12.1 3.6-1.9 5.5-4.8 5.5-8.6C43.4 21.4 38.8 17 32 17Z"
      />
      <path
        stroke="#294338"
        strokeLinecap="round"
        strokeWidth={3.8}
        d="M21.8 22.7c-6.2-4.5-12.3-1.8-13.4 3.3-1.1 5.1 3.2 8.8 8.4 8.1 2.8-.4 5-1.9 7.1-4.6M42.2 23c6.1-.6 10.8-3.7 14.2-8.9"
      />
      <path
        stroke="#294338"
        strokeLinecap="round"
        strokeWidth={2.7}
        d="M32 17v44M24.6 16.3c1.7-4.1 4.2-6.5 7.4-6.5s5.7 2.4 7.4 6.5M32 9.8V6"
      />
    </g>
  </svg>
)
export { TeapotRouterLight }
export default TeapotRouterLight
