import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const MegabrainLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" width="1em" height="1em" {...props}>
    <rect width={24} height={24} fill="#0F172A" rx={5} />
    <path
      stroke="#FFF"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={1.8}
      d="M5 16.5V7.5l3.25 5 3.25-5v9M14 7.5v9h2.75a2.25 2.25 0 0 0 0-4.5H14m0 0h2.25a2.25 2.25 0 0 0 0-4.5H14"
    />
  </svg>
)
export { MegabrainLight }
export default MegabrainLight
