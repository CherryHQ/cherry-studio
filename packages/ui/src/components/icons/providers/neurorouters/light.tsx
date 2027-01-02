import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const NeuroroutersLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    fill="none"
    stroke="currentColor"
    strokeLinecap="round"
    strokeLinejoin="round"
    strokeWidth={2}
    viewBox="0 0 24 24"
    width="1em"
    height="1em"
    {...props}
  >
    <circle cx={5} cy={5} r={2} />
    <circle cx={5} cy={19} r={2} />
    <circle cx={19} cy={5} r={2} />
    <circle cx={19} cy={19} r={2} />
    <path d="M5 7v10M19 7v10M6.4 6.4l11.2 11.2" />
  </svg>
)
export { NeuroroutersLight }
export default NeuroroutersLight
