import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const SidehopLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
    <path fill="#111111" d="M44.57 21.43H75.43V36.86H44.57z" />
    <path fill="#111111" d="M29.14 36.86H44.57V52.29H29.14z" />
    <path fill="#111111" d="M44.57 52.29H75.43V67.71H44.57z" />
    <path fill="#111111" d="M75.43 67.71H90.86V83.14H75.43z" />
    <path fill="#111111" d="M29.14 83.14H75.43V98.57H29.14z" />
    <path fill="#19E76E" d="M75.43 21.43H90.86V36.86H75.43z" />
  </svg>
)
export { SidehopLight }
export default SidehopLight
