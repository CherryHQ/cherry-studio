import type { SVGProps } from 'react'

const UncensoredlabsLight = (props: SVGProps<SVGSVGElement>) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" {...props}>
    <rect width="29" height="29" fill="#f0efeb" />
    <g
      transform="translate(4.5 4.5) scale(0.833333)"
      fill="none"
      stroke="#080808"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round">
      <path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1" />
      <path d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" />
    </g>
  </svg>
)

export { UncensoredlabsLight }
export default UncensoredlabsLight
