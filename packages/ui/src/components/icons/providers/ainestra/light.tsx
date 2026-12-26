import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const AinestraLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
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
    <path d="M12 3L4 20h3.6l1.7-3.8h5.4L16.4 20H20L12 3z" />
    <path d="M10.4 13.4L12 9.6l1.6 3.8h-3.2z" />
  </svg>
)
export { AinestraLight }
export default AinestraLight
