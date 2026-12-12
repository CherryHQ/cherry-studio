import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
import { inlinePng } from './inline-png'
const DoubaoDark: IconComponent = (props: SVGProps<SVGSVGElement>) => {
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
      <path fill="#1E2C3E" d="M0 0H120V120H0z" />
      <g transform="translate(4.412 4.412)scale(.92647)">
        <mask
          id={`${iconId}-doubaodark__a`}
          width={90}
          height={90}
          x={15}
          y={15}
          maskUnits="userSpaceOnUse"
          style={{
            maskType: 'luminance'
          }}>
          <path fill="#fff" d="M105 15H15V105H105V15Z" />
        </mask>
        <g mask={`url(#${iconId}-doubaodark__a)`}>
          <path fill={`url(#${iconId}-doubaodark__b)`} d="M105 15H15V105H105V15Z" />
        </g>
        <defs>
          <pattern id={`${iconId}-doubaodark__b`} width={1} height={1} patternContentUnits="objectBoundingBox">
            <use xlinkHref={`#${iconId}-doubaodark__c`} transform="scale(.00313)" />
          </pattern>
          <image
            xlinkHref={inlinePng}
            id={`${iconId}-doubaodark__c`}
            width={320}
            height={320}
            preserveAspectRatio="none"
          />
        </defs>
      </g>
    </svg>
  )
}
export { DoubaoDark }
export default DoubaoDark
