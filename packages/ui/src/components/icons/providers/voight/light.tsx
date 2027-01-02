import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const VoightLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
    <path
      stroke="#000"
      strokeLinecap="round"
      strokeWidth={2.6}
      d="M2 2h26M3.2 3.6 14 25M26.8 3.6 16 25"
      transform="translate(25.5 28.95)scale(2.3)"
    />
  </svg>
)
export { VoightLight }
export default VoightLight
