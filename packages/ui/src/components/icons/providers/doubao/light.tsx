import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
import { inlinePng } from './inline-png'
const DoubaoLight: IconComponent = (props: SVGProps<SVGSVGElement>) => {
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
      <path fill="#EDF5FF" d="M0 0H120V120H0z" />
      <g transform="translate(4.412 4.412)scale(.92647)">
        <mask
          id={`${iconId}-doubaolight__a`}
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
        <g mask={`url(#${iconId}-doubaolight__a)`}>
          <path fill={`url(#${iconId}-doubaolight__b)`} d="M105 15H15V105H105V15Z" />
        </g>
        <defs>
          <pattern id={`${iconId}-doubaolight__b`} width={1} height={1} patternContentUnits="objectBoundingBox">
            <use xlinkHref={`#${iconId}-doubaolight__c`} transform="scale(.00313)" />
          </pattern>
          <image
            xlinkHref={inlinePng}
            id={`${iconId}-doubaolight__c`}
            width={320}
            height={320}
            preserveAspectRatio="none"
          />
        </defs>
      </g>
    </svg>
  )
}
export { DoubaoLight }
export default DoubaoLight
