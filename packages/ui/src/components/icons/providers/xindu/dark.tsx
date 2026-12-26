import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const XinduDark: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="#171717" d="M0 0H120V120H0z" />
    <path
      fill="#FF6420"
      d="M111 29.6L132.4 39.8V72.4C125.2 73.5 118.1 74.8 111 76.2V29.6Z"
      transform="matrix(.5 0 0 .5 15 15)"
    />
    <path fill="#F4F6F8" d="M39 10L97 29V81C77 88 56 101 39 117V10Z" transform="matrix(.5 0 0 .5 15 15)" />
    <path
      fill="#F4F6F8"
      d="M111 28L155 10V168L107 148V120C107 115.2 110.2 112 116 112C110.2 112 106 108.4 105 103C104 108.4 99.8 112 94 112C99.5 112 103 115 103.5 119.5C92.5 133.5 83.2 150.5 78 170H25C49 124 93 83 147 70C142 70.3 137 71 132 72V40L111 30V28Z"
      transform="matrix(.5 0 0 .5 15 15)"
    />
  </svg>
)
export { XinduDark }
export default XinduDark
