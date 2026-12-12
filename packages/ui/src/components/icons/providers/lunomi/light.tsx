import { type SVGProps, useId } from 'react'

import type { IconComponent } from '../../types'
const LunomiLight: IconComponent = (props: SVGProps<SVGSVGElement>) => {
  const iconId = useId()

  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
      <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
      <defs>
        <linearGradient id={`${iconId}-lunomilight__a`} x1={458} x2={514} y1={0} y2={0} gradientUnits="userSpaceOnUse">
          <stop offset={0} stopColor="#2fbfad" stopOpacity={0} />
          <stop offset={1} stopColor="#2fbfad" />
        </linearGradient>
      </defs>
      <path
        fill="#111414"
        d="M314 200.5A27.5 27.5 0 0 1 369 200.5V407A12 12 0 0 0 381 419H522L538 404H552C552 440 535 465 505 465H400A86 86 0 0 1 314 379Z"
        transform="matrix(.28 0 0 .28 -61.24 -29.32)"
      />
      <path
        fill={`url(#${iconId}-lunomilight__a)`}
        d="M462 419H522L538 404H552C552 440 535 465 505 465H462Z"
        transform="matrix(.28 0 0 .28 -61.24 -29.32)"
      />
      <path
        stroke="#2fbfad"
        strokeLinejoin="round"
        strokeWidth={30}
        d="M406 389C402 352 431 332 461 332C484 332 500 345 504 365C524 360 541 380 538 404C537 420 531 433 519 440"
        transform="matrix(.28 0 0 .28 -61.24 -29.32)"
      />
    </svg>
  )
}
export { LunomiLight }
export default LunomiLight
