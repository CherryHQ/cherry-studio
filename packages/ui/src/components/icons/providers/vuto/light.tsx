import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'

const VutoLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="#FFF" d="M0 0H120V120H0z" />
    <path fill="#6D28D9" d="M24 28H43.5L60 72.5L76.5 28H96L68.5 96H51.5L24 28Z" />
  </svg>
)

export { VutoLight }
export default VutoLight
