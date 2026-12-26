import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const VeseloLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="#FFF" d="M0 0H120V120H0z" />
    <path fill="#171717" d="M16 22.5h19.5L60 79.5l24.5-57H104L68.5 100h-17L16 22.5z" />
  </svg>
)
export { VeseloLight }
export default VeseloLight
