import {
  CheckCircle2,
  CircleDot,
  CircleSlash,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Loader2,
  MinusCircle,
  X,
  XCircle
} from 'lucide-react'
import { type MouseEvent, type ReactNode, useEffect, useState } from 'react'

import { Avatar, AvatarFallback, AvatarImage, Badge, Button, Tooltip } from '@cherrystudio/ui'

import { pullRequestStatus, type PullRequestStatus } from '../review'
import type { PullRequestCheck } from '../server/rpcContract'
import { useGitHubPage } from './pageApi'

/** GitHub's merged / completed purple: a status color the design system has no semantic role for. */
export const MERGED_TEXT_CLASS = 'text-violet-600 dark:text-violet-400'
export const MERGED_BADGE_CLASS = 'border-violet-500/30 bg-violet-500/10 text-violet-600 dark:text-violet-400'

const ICON_CLASS = 'size-3.5 shrink-0'

// Prevent Windows autoscroll on press and Linux selection paste on release.
function preventMiddleButtonDefaultOnTab(event: MouseEvent<HTMLDivElement>): boolean {
  // Portaled tooltips bubble through React even when the native event is outside the tab.
  if (event.button !== 1 || !event.nativeEvent.composedPath().includes(event.currentTarget)) return false
  event.preventDefault()
  return true
}

export function GitHubDetailTab({
  number,
  icon,
  isActive,
  closeLabel,
  onSelect,
  onClose
}: {
  readonly number: number
  readonly icon: ReactNode
  readonly isActive: boolean
  readonly closeLabel: string
  readonly onSelect: () => void
  readonly onClose: () => void
}) {
  return (
    <div
      onMouseDown={preventMiddleButtonDefaultOnTab}
      onMouseUp={preventMiddleButtonDefaultOnTab}
      onAuxClick={(event) => {
        if (preventMiddleButtonDefaultOnTab(event)) onClose()
      }}
      className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
        isActive
          ? 'border-border bg-background font-medium text-foreground shadow-2xs'
          : 'border-transparent text-muted-foreground hover:bg-accent hover:text-foreground'
      }`}>
      <button type="button" onClick={onSelect} className="flex items-center gap-1.5">
        {icon}
        <span className="font-mono">#{number}</span>
      </button>
      <Tooltip content={closeLabel} asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={closeLabel}
          onClick={onClose}
          className="size-4 rounded-sm text-muted-foreground hover:text-foreground">
          <X className="size-3" />
        </Button>
      </Tooltip>
    </div>
  )
}

const prIcons = {
  'git-merge': GitMerge,
  'git-pull-request-closed': GitPullRequestClosed,
  'git-pull-request-draft': GitPullRequestDraft,
  'pull-request': GitPullRequest
}
const prText = {
  done: MERGED_TEXT_CLASS,
  error: 'text-error',
  muted: 'text-muted-foreground',
  warning: 'text-warning-subtle-foreground',
  success: 'text-success'
}
const prBadges = {
  done: MERGED_BADGE_CLASS,
  error: 'border-error-border bg-error-subtle text-error-subtle-foreground',
  muted: 'border-border bg-muted text-muted-foreground',
  warning: 'border-warning-border bg-warning-subtle text-warning-subtle-foreground',
  success: 'border-success-border bg-success-subtle text-success-subtle-foreground'
}

export function PrStateIcon({ pr }: { readonly pr: PullRequestStatus }) {
  const { icon } = pullRequestStatus(pr)
  const Icon = prIcons[icon.symbol]
  return <Icon className={`${ICON_CLASS} lucide-custom ${prText[icon.tone]}`} />
}

export function PrStateBadge({ pr, t }: { readonly pr: PullRequestStatus; readonly t: (key: string) => string }) {
  const { icon, labelKey } = pullRequestStatus(pr)
  const Icon = prIcons[icon.symbol]
  return (
    <Badge variant="outline" className={`gap-1 ${prBadges[icon.tone]}`}>
      <Icon className="size-3 shrink-0" />
      {t(labelKey)}
    </Badge>
  )
}

export function IssueStateIcon({
  state,
  stateReason,
  className = ICON_CLASS
}: {
  readonly state: 'OPEN' | 'CLOSED'
  readonly stateReason: string | null
  readonly className?: string
}) {
  if (state === 'OPEN') return <CircleDot className={`${className} text-success`} />
  if (stateReason === 'NOT_PLANNED') return <CircleSlash className={`${className} text-muted-foreground`} />
  return <CheckCircle2 className={`${className} ${MERGED_TEXT_CLASS}`} />
}

export function CheckStateIcon({
  state,
  className = ICON_CLASS
}: {
  readonly state: PullRequestCheck['normalizedState']
  readonly className?: string
}) {
  if (state === 'SUCCESS') return <CheckCircle2 className={`${className} text-success`} />
  if (state === 'FAILURE' || state === 'CANCELLED') return <XCircle className={`${className} text-error`} />
  if (state === 'PENDING') return <Loader2 className={`${className} animate-spin text-warning`} />
  return <MinusCircle className={`${className} text-muted-foreground`} />
}

/** Count of active filters shown inside a filter trigger button. */
export function FilterCountBadge({ count }: { readonly count: number }) {
  return (
    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-secondary px-1 text-[10px] font-medium tabular-nums text-secondary-foreground">
      {count}
    </span>
  )
}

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

function GitHubAvatarImage({ login, url }: { login: string; url: string }) {
  const { avatar } = useGitHubPage()
  const [image, setImage] = useState<string | null>(null)
  useEffect(() => {
    let current = true
    void avatar(url).then((value) => {
      if (current) setImage(value)
    })
    return () => {
      current = false
    }
  }, [avatar, url])
  return image ? <AvatarImage src={image} alt={login} className="object-cover" /> : null
}

export function SmallAvatar({
  login,
  avatarUrl,
  size = 16
}: {
  readonly login: string
  readonly avatarUrl: string | null
  readonly size?: number
}) {
  let hash = 0
  for (let i = 0; i < login.length; i += 1) {
    hash = (hash + login.charCodeAt(i)) % AVATAR_TONES.length
  }
  const toneCls = AVATAR_TONES[hash] ?? AVATAR_TONES[0]

  return (
    <Avatar className="ring-1 ring-border-subtle" style={{ width: size, height: size }}>
      {avatarUrl && <GitHubAvatarImage key={avatarUrl} login={login} url={avatarUrl} />}
      <AvatarFallback aria-label={login} className={`border text-[9px] font-semibold uppercase ${toneCls}`}>
        {login.slice(0, 1)}
      </AvatarFallback>
    </Avatar>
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
