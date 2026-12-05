import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const ApistoreLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
    <g fill="#1662D9">
      <path d="M10.1 2h3.8l8.1 20h-4.4L12 6.9 8.6 15.4c-1.6.4-3 1-4.3 1.8z" transform="matrix(4.2 0 0 4.2 8.34 9.6)" />
      <path
        d="M2.6 22c2.6-3.6 7.4-6 13.6-6.4l.9 2.1c-5.6.1-10.3 1.7-13.6 4.3z"
        transform="matrix(4.2 0 0 4.2 8.34 9.6)"
      />
    </g>
  </svg>
)
export { ApistoreLight }
export default ApistoreLight
