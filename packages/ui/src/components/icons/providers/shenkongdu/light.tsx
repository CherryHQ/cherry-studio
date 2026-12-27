import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const ShenkongduLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 64 64" width="1em" height="1em" {...props}>
    <rect width={64} height={64} fill="#0F6A5C" rx={14} />
    <path
      stroke="#FFF"
      strokeLinecap="round"
      strokeWidth={5}
      d="M18 44V24C18 18.477 22.477 14 28 14H36C41.523 14 46 18.477 46 24V44"
    />
    <path
      stroke="#A7F3D0"
      strokeLinecap="round"
      strokeWidth={4}
      d="M25 44V27C25 23.134 28.134 20 32 20C35.866 20 39 23.134 39 27V44"
    />
    <circle cx={32} cy={34} r={3.5} fill="#FFF" />
  </svg>
)
export { ShenkongduLight }
export default ShenkongduLight
