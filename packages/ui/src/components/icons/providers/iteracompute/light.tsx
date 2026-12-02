import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
const IteracomputeLight: IconComponent = (props: SVGProps<SVGSVGElement>) => {
  const iconId = useId()

  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
      <path fill="#FFF" d="M0 0H120V120H0z" />
      <g fill={`url(#${iconId}-iteracomputelight__a)`} transform="translate(15 15)scale(.18)">
        <path d="M449.856 137.5A225 225 0 1 0 185 463.834L185 359.544A130 130 0 1 1 367.583 185Z" />
        <path d="M213 170H287V376A130 130 0 0 0 367.583 315L449.856 362.5A225 225 0 0 1 213 471.045Z" />
      </g>
      <defs>
        <linearGradient
          id={`${iconId}-iteracomputelight__a`}
          x1={70}
          x2={410}
          y1={450}
          y2={45}
          gradientUnits="userSpaceOnUse">
          <stop stopColor="#087DFF" />
          <stop offset={0.52} stopColor="#2898FF" />
          <stop offset={1} stopColor="#59BDFD" />
        </linearGradient>
      </defs>
    </svg>
  )
}
export { IteracomputeLight }
export default IteracomputeLight
