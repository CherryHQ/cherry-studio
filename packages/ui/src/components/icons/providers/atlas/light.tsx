import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const AtlasLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="1em" height="1em" {...props}>
    <g fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth={56}>
      <path stroke="#BE9DF8" d="M40 140 200 256 40 372" />
      <path stroke="#49C3DB" d="M176 140 336 256 176 372" />
      <path stroke="#12B981" d="M312 140 472 256 312 372" />
    </g>
  </svg>
)
export { AtlasLight }
export default AtlasLight
