import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const InferLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="#0D1410" d="M0 0H120V120H0z" />
    <g fill="#F4F4EF">
      <path
        d="M393 704 455 538H531L548 446C568 346 656 270 755 270H889L840 424H781C746 424 722 444 715 477L707 538H895ZM496 714l199-75-77 313H436Z"
        transform="scale(.0957)"
      />
    </g>
  </svg>
)
export { InferLight }
export default InferLight
