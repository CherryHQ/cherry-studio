import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
const XiuaiLight: IconComponent = (props: SVGProps<SVGSVGElement>) => {
  const iconId = useId()

  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 64 64" {...props}>
      <defs>
        <mask id={`${iconId}-xiuailight__a`}>
          <path fill="#fff" d="M0 0H64V64H0z" />
          <path fill="#000" d="M32 26.75 37.25 32 32 37.25 26.75 32Z" />
        </mask>
      </defs>
      <g mask={`url(#${iconId}-xiuailight__a)`}>
        <path
          fill="#111318"
          d="M13.58 8h11.04c1.22 0 2.35.65 2.97 1.7l8.74 15.52-7.15 7.15L12.05 11.55C10.86 10.1 11.89 8 13.58 8Z"
        />
        <path
          fill="#E06A3C"
          d="M50.42 8H39.38c-1.22 0-2.35.65-2.97 1.7l-8.74 15.52 7.15 7.15 17.13-20.82C53.14 10.1 52.11 8 50.42 8Z"
        />
        <path
          fill="#111318"
          d="M13.58 56h11.04c1.22 0 2.35-.65 2.97-1.7l8.74-15.52-7.15-7.15-17.13 20.82C10.86 53.9 11.89 56 13.58 56Z"
        />
        <path
          fill="#252933"
          d="M50.42 56H39.38c-1.22 0-2.35-.65-2.97-1.7l-8.74-15.52 7.15-7.15 17.13 20.82C53.14 53.9 52.11 56 50.42 56Z"
        />
      </g>
    </svg>
  )
}
export { XiuaiLight }
export default XiuaiLight
