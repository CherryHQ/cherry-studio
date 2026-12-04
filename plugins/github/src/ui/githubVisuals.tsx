import { X } from 'lucide-react'
import type { MouseEvent } from 'react'

const HEX_COLOR_RE = /^[0-9a-fA-F]{6}$/

const AVATAR_TONES = [
  'border-info-border bg-info-subtle text-info-subtle-foreground',
  'border-success-border bg-success-subtle text-success-subtle-foreground',
  'border-warning-border bg-warning-subtle text-warning-subtle-foreground',
  'border-error-border bg-error-subtle text-error-subtle-foreground'
] as const

function normalizeHexColor(raw?: string | null): string | null {
  if (!raw) return null
  const stripped = raw.trim().replace(/^#/, '')
  return HEX_COLOR_RE.test(stripped) ? stripped.toLowerCase() : null
}

/**
 * GitHub label pill tinted from the label's repository color via CSS color-mix
 * so it retains crisp contrast across both light and dark themes.
 */
export function GitHubLabelBadge({
  name,
  color,
  size = 'xs',
  onClick,
  onRemove,
  disabled,
  removeAriaLabel
}: {
  readonly name: string
  readonly color?: string | null
  readonly size?: 'xs' | 'sm'
  readonly onClick?: (event: MouseEvent<HTMLElement>) => void
  readonly onRemove?: () => void
  readonly disabled?: boolean
  readonly removeAriaLabel?: string
}) {
  const hex = normalizeHexColor(color)
  const sizeCls =
    size === 'sm'
      ? 'h-5.5 gap-1 rounded-md border px-2 text-[11px] font-medium leading-none'
      : 'h-[18px] gap-1 rounded-md border px-1.5 text-[10.5px] font-medium leading-none'
  const fallbackCls = hex ? '' : 'border-border bg-secondary text-secondary-foreground'
  const interactiveCls = onClick ? 'cursor-pointer transition-opacity hover:opacity-85' : ''
  const style = hex
    ? {
        backgroundColor: `color-mix(in srgb, #${hex} 14%, transparent)`,
        borderColor: `color-mix(in srgb, #${hex} 34%, transparent)`,
        color: `color-mix(in srgb, #${hex} 72%, var(--foreground))`
      }
    : undefined

  return (
    <span
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={
        onClick
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onClick(event as unknown as MouseEvent<HTMLElement>)
              }
            }
          : undefined
      }
      style={style}
      className={`inline-flex shrink-0 items-center ${sizeCls} ${fallbackCls} ${interactiveCls}`}>
      <span className="truncate max-w-28">{name}</span>
      {onRemove && (
        <button
          type="button"
          disabled={disabled}
          aria-label={removeAriaLabel ?? name}
          onClick={(event) => {
            event.stopPropagation()
            onRemove()
          }}
          className="rounded-xs p-0.5 opacity-70 transition-opacity hover:opacity-100 disabled:pointer-events-none">
          <X className="size-2.5" />
        </button>
      )}
    </span>
  )
}

/**
 * GitHub user avatar with deterministic semantic color initial fallback.
 */
export function SmallAvatar({
  login,
  avatarUrl,
  size = 16
}: {
  readonly login: string
  readonly avatarUrl: string | null
  readonly size?: number
}) {
  if (avatarUrl) {
    return (
      <img
        src={avatarUrl}
        alt={login}
        width={size}
        height={size}
        className="shrink-0 rounded-full object-cover ring-1 ring-border/70"
        style={{ width: size, height: size }}
      />
    )
  }

  let hash = 0
  for (let i = 0; i < login.length; i += 1) {
    hash = (hash + login.charCodeAt(i)) % AVATAR_TONES.length
  }
  const toneCls = AVATAR_TONES[hash] ?? AVATAR_TONES[0]

  return (
    <span
      aria-label={login}
      className={`inline-flex shrink-0 items-center justify-center rounded-full border text-[9px] font-semibold uppercase ${toneCls}`}
      style={{ width: size, height: size }}>
      {login.slice(0, 1)}
    </span>
  )
}

export function formatRelativeTime(iso: string, t: (key: string, vars?: Record<string, unknown>) => string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return t('inbox.time.just_now')
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return t('inbox.time.minutes_ago', { count: mins })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return t('inbox.time.hours_ago', { count: hours })
  const days = Math.floor(hours / 24)
  return t('inbox.time.days_ago', { count: days })
}
