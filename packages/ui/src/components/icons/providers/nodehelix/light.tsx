import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
const NodehelixLight: IconComponent = (props: SVGProps<SVGSVGElement>) => {
  const iconId = useId()

  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
      <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
      <defs>
        <mask
          id={`${iconId}-nodehelixlight__a`}
          width={40}
          height={40}
          x={0}
          y={0}
          maskUnits="userSpaceOnUse"
          style={{ maskType: 'luminance' }}>
          <path fill="#fff" d="M0 0H40V40H0z" />
          <path d="M12 20C12 26.8 28 26.2 28 33" stroke="#000" strokeLinecap="round" strokeWidth={9.4} />
        </mask>
        <mask
          id={`${iconId}-nodehelixlight__b`}
          width={40}
          height={40}
          x={0}
          y={0}
          maskUnits="userSpaceOnUse"
          style={{ maskType: 'luminance' }}>
          <path fill="#fff" d="M0 0H40V40H0z" />
          <path d="M12 7C12 13.8 28 13.2 28 20" stroke="#000" strokeLinecap="round" strokeWidth={9.4} />
        </mask>
      </defs>
      <g transform="translate(16 16) scale(2.2)">
        <g transform="rotate(26 20 20)">
          <path
            d="M28 7C28 13.8 12 13.2 12 20C12 26.8 28 26.2 28 33"
            mask={`url(#${iconId}-nodehelixlight__b)`}
            stroke="#111318"
            strokeLinecap="round"
            strokeWidth={5.6}
          />
          <path
            d="M12 7C12 13.8 28 13.2 28 20C28 26.8 12 26.2 12 33"
            mask={`url(#${iconId}-nodehelixlight__a)`}
            stroke="#0D9488"
            strokeLinecap="round"
            strokeWidth={5.6}
          />
        </g>
      </g>
    </svg>
  )
}
export { NodehelixLight }
export default NodehelixLight
