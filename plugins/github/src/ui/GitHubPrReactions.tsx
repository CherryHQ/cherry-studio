import { SmilePlus } from 'lucide-react'

import { Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'

import type { PrReactionContent, PrReactionGroup } from '../server/rpcContract'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

const REACTION_EMOJI: Record<PrReactionContent, string> = {
  THUMBS_UP: '👍',
  THUMBS_DOWN: '👎',
  LAUGH: '😄',
  HOORAY: '🎉',
  CONFUSED: '😕',
  HEART: '❤️',
  ROCKET: '🚀',
  EYES: '👀'
}

const REACTION_ORDER = Object.keys(REACTION_EMOJI) as PrReactionContent[]

export function GitHubPrReactionBar({
  reactions,
  disabled,
  onToggle,
  t
}: {
  readonly reactions: readonly PrReactionGroup[] | undefined
  readonly disabled?: boolean
  readonly onToggle: (content: PrReactionContent, add: boolean) => void
  readonly t: TranslateFn
}) {
  const groups = [...(reactions ?? [])].sort(
    (a, b) => REACTION_ORDER.indexOf(a.content) - REACTION_ORDER.indexOf(b.content)
  )
  return (
    <div className="flex flex-wrap items-center gap-1">
      {groups.map((group) => (
        <button
          key={group.content}
          type="button"
          disabled={disabled}
          aria-pressed={group.viewerHasReacted}
          onClick={() => onToggle(group.content, !group.viewerHasReacted)}
          className={`inline-flex h-5 items-center gap-1 rounded-full border px-1.5 text-[11px] tabular-nums transition-colors disabled:opacity-60 ${
            group.viewerHasReacted
              ? 'border-info/50 bg-info-subtle text-info-subtle-foreground'
              : 'border-border bg-background text-muted-foreground hover:bg-accent'
          }`}>
          <span>{REACTION_EMOJI[group.content]}</span>
          <span>{group.count}</span>
        </button>
      ))}
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={t('pr.reactions.add')}
            title={t('pr.reactions.add')}
            className="inline-flex size-5 items-center justify-center rounded-full text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 disabled:hidden">
            <SmilePlus className="size-3.5" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="flex w-auto gap-0.5 p-1">
          {REACTION_ORDER.map((content) => {
            const reacted = groups.some((g) => g.content === content && g.viewerHasReacted)
            return (
              <button
                key={content}
                type="button"
                aria-pressed={reacted}
                onClick={() => onToggle(content, !reacted)}
                className={`inline-flex size-7 items-center justify-center rounded-md text-base hover:bg-accent ${
                  reacted ? 'bg-info-subtle' : ''
                }`}>
                {REACTION_EMOJI[content]}
              </button>
            )
          })}
        </PopoverContent>
      </Popover>
    </div>
  )
}
