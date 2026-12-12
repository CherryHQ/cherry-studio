import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
import { inlinePng } from './inline-png'
const ThinkAnyDark: IconComponent = (props: SVGProps<SVGSVGElement>) => {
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
      <g transform="matrix(1.28571 0 0 1.28571 -18.214 -17.571)">
        <mask
          id={`${iconId}-thinkanydark__a`}
          width={65}
          height={65}
          x={28}
          y={28}
          maskUnits="userSpaceOnUse"
          style={{
            maskType: 'luminance'
          }}>
          <path fill="#fff" d="M93 28H28V93H93V28Z" />
        </mask>
        <g mask={`url(#${iconId}-thinkanydark__a)`}>
          <path fill={`url(#${iconId}-thinkanydark__b)`} d="M93 28H28V93H93V28Z" />
        </g>
        <defs>
          <pattern id={`${iconId}-thinkanydark__b`} width={1} height={1} patternContentUnits="objectBoundingBox">
            <use xlinkHref={`#${iconId}-thinkanydark__c`} transform="scale(.00467 .0039)" />
          </pattern>
          <image
            xlinkHref={inlinePng}
            id={`${iconId}-thinkanydark__c`}
            width={214}
            height={256}
            preserveAspectRatio="none"
            style={{
              filter: 'brightness(1.6)'
            }}
          />
        </defs>
      </g>
    </svg>
  )
}
export { ThinkAnyDark }
export default ThinkAnyDark
