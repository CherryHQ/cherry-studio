import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
import { inlinePng } from './inline-png'
const XiaoyiLight: IconComponent = (props: SVGProps<SVGSVGElement>) => {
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
      <g transform="translate(-34.5 -34.5)scale(1.575)">
        <path fill={`url(#${iconId}-xiaoyilight__a)`} d="M25 25H95V95H25z" />
        <defs>
          <pattern id={`${iconId}-xiaoyilight__a`} width={1} height={1} patternContentUnits="objectBoundingBox">
            <use xlinkHref={`#${iconId}-xiaoyilight__b`} transform="scale(.00313)" />
          </pattern>
          <image
            xlinkHref={inlinePng}
            id={`${iconId}-xiaoyilight__b`}
            width={320}
            height={320}
            preserveAspectRatio="none"
          />
        </defs>
      </g>
    </svg>
  )
}
export { XiaoyiLight }
export default XiaoyiLight
