import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
import { inlinePng } from './inline-png'
const YouDark: IconComponent = (props: SVGProps<SVGSVGElement>) => {
  const iconId = useId()

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      xmlnsXlink="http://www.w3.org/1999/xlink"
      width="1em"
      height="1em"
      fill="none"
      viewBox="0 0 120 120"
      {...props}>
      <path fill="#24262B" d="M0 0H120V120H0z" />
      <g transform="matrix(1.27919 0 0 1.27919 -16.112 -17.39)">
        <mask
          id={`${iconId}-youdark__a`}
          width={65}
          height={65}
          x={27}
          y={28}
          maskUnits="userSpaceOnUse"
          style={{
            maskType: 'luminance'
          }}>
          <path fill="#fff" d="M92 28H27V93H92V28Z" />
        </mask>
        <g mask={`url(#${iconId}-youdark__a)`}>
          <path fill={`url(#${iconId}-youdark__b)`} d="M92 28H27V93H92V28Z" />
        </g>
        <defs>
          <pattern id={`${iconId}-youdark__b`} width={1} height={1} patternContentUnits="objectBoundingBox">
            <use xlinkHref={`#${iconId}-youdark__c`} transform="scale(.01176 .0119)" />
          </pattern>
          <image xlinkHref={inlinePng} id={`${iconId}-youdark__c`} width={85} height={84} preserveAspectRatio="none" />
        </defs>
      </g>
    </svg>
  )
}
export { YouDark }
export default YouDark
