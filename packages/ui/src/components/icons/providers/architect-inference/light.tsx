import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const ArchitectInferenceLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="#2C4170" d="M0 0H120V120H0z" />
    <g stroke="#FFF" strokeLinecap="round" strokeWidth={2.6}>
      <path strokeLinejoin="round" d="M9 10.5 14.5 16 9 21.5" transform="scale(3.75)" />
      <path d="M17 22h6.5" transform="scale(3.75)" />
    </g>
  </svg>
)
export { ArchitectInferenceLight }
export default ArchitectInferenceLight
