import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const SteadyrouterLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="#0f766e" d="M0 0H120V120H0z" />
    <path
      stroke="#fff"
      strokeLinecap="round"
      strokeWidth={12.5}
      d="M80 37.5C72.5 27.5 42.5 27.5 40 45C37.5 62.5 80 52.5 80 72.5C80 92.5 47.5 95 37.5 82.5"
    />
  </svg>
)
export { SteadyrouterLight }
export default SteadyrouterLight
