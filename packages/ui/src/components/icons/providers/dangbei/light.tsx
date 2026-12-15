import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
import { inlinePng } from './inline-png'
const DangbeiLight: IconComponent = (props: SVGProps<SVGSVGElement>) => {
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
      <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
      <g transform="matrix(1.3057 0 0 1.3057 -18.995 -18.56)">
        <mask
          id={`${iconId}-dangbeilight__a`}
          width={65}
          height={65}
          x={28}
          y={27}
          maskUnits="userSpaceOnUse"
          style={{ maskType: 'luminance' }}>
          <path fill="#fff" d="M93 27H28V92H93V27Z" />
        </mask>
        <g mask={`url(#${iconId}-dangbeilight__a)`}>
          <mask
            id={`${iconId}-dangbeilight__b`}
            width={65}
            height={65}
            x={28}
            y={27}
            maskUnits="userSpaceOnUse"
            style={{ maskType: 'luminance' }}>
            <path fill="#fff" d="M93 27H28V92H93V27Z" />
          </mask>
          <g mask={`url(#${iconId}-dangbeilight__b)`}>
            <path fill={`url(#${iconId}-dangbeilight__c)`} d="M92.238 31.6972H28.7617V88.4961H92.238V31.6972Z" />
          </g>
        </g>
        <defs>
          <pattern id={`${iconId}-dangbeilight__c`} width={1} height={1} patternContentUnits="objectBoundingBox">
            <use xlinkHref={`#${iconId}-dangbeilight__d`} transform="scale(.0012 .00135)" />
          </pattern>
          <image
            xlinkHref={inlinePng}
            id={`${iconId}-dangbeilight__d`}
            width={827}
            height={740}
            preserveAspectRatio="none"
          />
        </defs>
      </g>
    </svg>
  )
}
export { DangbeiLight }
export default DangbeiLight
