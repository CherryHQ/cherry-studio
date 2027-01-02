import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
const FlatkeyLight: IconComponent = (props: SVGProps<SVGSVGElement>) => {
  const iconId = useId()

  return (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 64 64" {...props}>
    <defs>
      <linearGradient id={`${iconId}-flatkeylight__a`} x1={0} x2={1} y1={0} y2={1}>
        <stop offset={0} stopColor="#A855F7" />
        <stop offset={1} stopColor="#6D28D9" />
      </linearGradient>
    </defs>
    <path
      fill={`url(#${iconId}-flatkeylight__a)`}
      d="M32 5.5 C39 8.5 46 10.3 52.5 11.2 C55 11.6 56.5 13.4 56.5 15.9 V29.5 C56.5 44 46 53.5 32 58.5 C18 53.5 7.5 44 7.5 29.5 V15.9 C7.5 13.4 9 11.6 11.5 11.2 C18 10.3 25 8.5 32 5.5 Z"
    />
    <circle cx={32} cy={22.5} r={6.8} fill="#FFF" />
    <circle cx={32} cy={22.5} r={2.7} fill="#6D28D9" />
    <rect width={4.8} height={20} x={29.6} y={26} fill="#FFF" rx={2.4} />
    <rect width={7.6} height={3.6} x={33.2} y={36.5} fill="#FFF" rx={1.8} />
    <rect width={5.8} height={3.6} x={33.2} y={42} fill="#FFF" rx={1.8} />
  </svg>
  )
}
export { FlatkeyLight }
export default FlatkeyLight
