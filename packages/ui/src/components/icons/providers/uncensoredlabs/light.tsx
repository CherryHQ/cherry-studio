import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const UncensoredlabsLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="#f0efeb" d="M0 0H120V120H0z" />
    <g fill="#080808">
      <path
        d="M6 4.5L12 10.5V18.5A4 4 0 0 0 20 18.5V18L26 12V18.5A10 10 0 0 1 6 18.5Z"
        transform="matrix(3 0 0 3 12 12)"
      />
      <path d="M20 9.5L26 3.5V9.2L20 15.2Z" transform="matrix(3 0 0 3 12 12)" />
    </g>
  </svg>
)
export { UncensoredlabsLight }
export default UncensoredlabsLight
