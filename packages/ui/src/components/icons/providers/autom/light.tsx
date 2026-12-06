import type { SVGProps } from 'react'

import type { IconComponent } from '../../types'
const AutomLight: IconComponent = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" fill="none" viewBox="0 0 120 120" {...props}>
    <path fill="var(--icon-neutral-background, #FFFFFF)" d="M0 0H120V120H0z" />
    <path
      stroke="#3E73ED"
      strokeWidth={1.75}
      d="M10 2V8.1802C10 9.54349 8.32847 10.1999 7.40081 9.20087L3.5 5M20 12H13.8198C12.4565 12 11.8001 10.3285 12.7991 9.40081L17 5.5M10 22V15.8198C10 14.4565 11.6715 13.8001 12.5992 14.7991L16.5 19M0 12L6.1802 12C7.54349 12 8.19989 13.6715 7.20087 14.5992L3 18.5"
      transform="matrix(3.8 0 0 3.8 22 14.4)"
    />
  </svg>
)
export { AutomLight }
export default AutomLight
