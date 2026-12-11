import type { FC } from 'react'

type BrandIconProps = { className?: string }

// Brand marks for the program a shell command runs; shapes follow Simple Icons (CC0).
export const GitBrandIcon: FC<BrandIconProps> = ({ className }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
    <path
      fill="#F05032"
      d="M23.546 10.93 13.067.452a1.55 1.55 0 0 0-2.188 0L8.708 2.627l2.76 2.76a1.838 1.838 0 0 1 2.327 2.341l2.658 2.66a1.838 1.838 0 1 1-1.103 1.033l-2.48-2.48v6.525a1.838 1.838 0 1 1-1.512-.054V8.835a1.838 1.838 0 0 1-.997-2.41L7.636 3.7.45 10.881a1.55 1.55 0 0 0 0 2.189l10.48 10.477a1.55 1.55 0 0 0 2.186 0l10.43-10.43a1.55 1.55 0 0 0 0-2.187"
    />
  </svg>
)

export const GitHubBrandIcon: FC<BrandIconProps> = ({ className }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
    <path
      fill="currentColor"
      d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.385-1.335-1.755-1.335-1.755-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23a11.5 11.5 0 0 1 6 0c2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"
    />
  </svg>
)

export const PnpmBrandIcon: FC<BrandIconProps> = ({ className }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
    <g fill="#F9AD00">
      <rect x="0" y="0" width="7" height="7" />
      <rect x="8.5" y="0" width="7" height="7" />
      <rect x="17" y="0" width="7" height="7" />
      <rect x="17" y="8.5" width="7" height="7" />
    </g>
    <g fill="#4E4E4E">
      <rect x="8.5" y="8.5" width="7" height="7" />
      <rect x="0" y="17" width="7" height="7" />
      <rect x="8.5" y="17" width="7" height="7" />
      <rect x="17" y="17" width="7" height="7" />
    </g>
  </svg>
)

export const NpmBrandIcon: FC<BrandIconProps> = ({ className }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
    <rect width="24" height="24" rx="2" fill="#CB3837" />
    <path fill="#fff" d="M5 5h14v14h-3.5V8.5H12V19H5z" />
  </svg>
)

export const NodeBrandIcon: FC<BrandIconProps> = ({ className }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
    <path fill="#5FA04E" d="M12 1.5 21.1 6.75v10.5L12 22.5l-9.1-5.25V6.75z" />
  </svg>
)
