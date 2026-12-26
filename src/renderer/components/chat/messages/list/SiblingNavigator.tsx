/**
 * `< i/N >` navigator rendered next to a user message that belongs to a
 * sibling group (i.e. an alternate-branch group created via the edit-and-
 * resend flow). Clicking the arrows flips the topic's `activeNodeId` to the
 * previous / next branch; the messages pane revalidates and re-renders.
 */

import { Check, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { type FC, useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger
} from '@cherrystudio/ui'
import { loggerService } from '@logger'

import { useMessageListActions, useMessageListUi } from '../MessageListProvider'

const logger = loggerService.withContext('SiblingNavigator')

type SiblingNavFocusKind = 'prev' | 'next' | 'trigger'

type PendingSiblingNavigatorFocus = {
  kind: SiblingNavFocusKind
  targetId: string
}

// Survives the branch-switch remount: the old navigator unmounts when the
// messages pane revalidates, so the newly mounted navigator for the target
// branch consumes this and restores focus to the same control.
let pendingSiblingNavigatorFocus: PendingSiblingNavigatorFocus | null = null

export function __testResetPendingSiblingNavigatorFocus() {
  pendingSiblingNavigatorFocus = null
}

interface Props {
  messageId: string
}

const SiblingNavigator: FC<Props> = ({ messageId }) => {
  const rootRef = useRef<HTMLDivElement>(null)
  const currentItemRef = useRef<HTMLDivElement>(null)
  const prevRef = useRef<HTMLButtonElement>(null)
  const nextRef = useRef<HTMLButtonElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const { t } = useTranslation()
  const actions = useMessageListActions('group')
  const messageUi = useMessageListUi()
  const siblings = messageUi.getMessageSiblings?.(messageId)

  const focusKind = useCallback((kind: SiblingNavFocusKind) => {
    const target = kind === 'prev' ? prevRef.current : kind === 'next' ? nextRef.current : triggerRef.current
    target?.focus({ preventScroll: true })
  }, [])

  // Restoring is only safe when focus was actually dropped (remount lands it
  // on <body>) or is already inside this pager. If the user deliberately moved
  // focus elsewhere (e.g. the composer) while the switch was in flight,
  // stealing it back would break their flow.
  const canRestoreFocus = useCallback(() => {
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (active === null || active === document.body) return true
    return rootRef.current?.contains(active) ?? false
  }, [])

  // Consume a pending restore left by the unmounted navigator for this branch.
  // Only the navigator for the activated branch may consume it: a fresh
  // siblings identity (e.g. a pagination rebuild landing first) also reaches
  // the still-mounted source navigator, and letting it consume would drop the
  // restore when the source then unmounts.
  useEffect(() => {
    if (!siblings) return
    const pending = pendingSiblingNavigatorFocus
    if (!pending || pending.targetId !== messageId) return
    pendingSiblingNavigatorFocus = null
    // Radix menu close and list re-render settle first; then place focus.
    // No cleanup cancellation: `siblings` is a fresh object per render in
    // some adapters, so a re-render before the frame would cancel it and
    // silently drop the restore. After unmount the refs are null and
    // focusKind no-ops, so letting the frame fire is safe.
    requestAnimationFrame(() => {
      if (canRestoreFocus()) focusKind(pending.kind)
    })
  }, [canRestoreFocus, focusKind, messageId, siblings])

  const switchTo = useCallback(
    async (targetId: string, focusKindOnReturn?: SiblingNavFocusKind) => {
      if (!actions.setActiveBranch) return
      // Identity token: a later switch overwrites the slot, and this call's
      // continuations must only clear/consume their own entry.
      const pending: PendingSiblingNavigatorFocus | null = focusKindOnReturn
        ? { kind: focusKindOnReturn, targetId }
        : null
      if (pending) {
        pendingSiblingNavigatorFocus = pending
      }
      try {
        await actions.setActiveBranch(targetId)
        // No-remount path: the same instance is still mounted, so restore here.
        // If it unmounted for the branch switch, refs are null and the pending
        // slot survives for the newly mounted navigator's effect.
        if (pending && pendingSiblingNavigatorFocus === pending) {
          requestAnimationFrame(() => {
            const stillMounted = prevRef.current !== null || nextRef.current !== null || triggerRef.current !== null
            if (stillMounted && pendingSiblingNavigatorFocus === pending) {
              pendingSiblingNavigatorFocus = null
              if (canRestoreFocus()) focusKind(pending.kind)
            }
          })
        }
      } catch (error) {
        if (pendingSiblingNavigatorFocus === pending) {
          pendingSiblingNavigatorFocus = null
        }
        logger.error('Failed to switch sibling branch', error as Error)
        actions.notifyError?.(error instanceof Error ? error.message : String(error))
      }
    },
    [actions, canRestoreFocus, focusKind]
  )

  const handleSwitch = useCallback(
    async (direction: -1 | 1) => {
      if (!siblings) return
      const { group, activeIndex } = siblings
      const target = group[(activeIndex + direction + group.length) % group.length]
      await switchTo(target.id, direction === -1 ? 'prev' : 'next')
    },
    [siblings, switchTo]
  )

  if (!siblings) return null

  const { group, activeIndex } = siblings

  return (
    <div
      ref={rootRef}
      className="inline-flex items-center gap-0.5 text-[11px] leading-none text-muted-foreground select-none">
      <button
        ref={prevRef}
        type="button"
        data-sibling-nav="prev"
        className="flex size-4.5 items-center justify-center rounded transition-colors hover:bg-muted hover:text-foreground"
        onClick={() => void handleSwitch(-1)}
        aria-label={t('common.previous')}>
        <ChevronLeft size={12} />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            data-sibling-nav="trigger"
            className="inline-flex min-w-8 items-center justify-center gap-1 rounded px-1 py-0.5 tabular-nums transition-colors hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground"
            aria-label={t('chat.message.branches')}>
            {activeIndex + 1}/{group.length}
            <ChevronDown size={10} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="max-h-80 w-72 max-w-[calc(100vw-2rem)]"
          onFocus={(event) => {
            if (event.target === event.currentTarget) {
              event.preventDefault()
              currentItemRef.current?.focus()
            }
          }}>
          <DropdownMenuLabel>{t('chat.message.branches')}</DropdownMenuLabel>
          {group.map((item, index) => (
            <DropdownMenuItem
              key={item.id}
              ref={index === activeIndex ? currentItemRef : undefined}
              className={index === activeIndex ? 'bg-accent' : undefined}
              onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest' })}
              title={item.preview}
              onSelect={() => {
                if (index !== activeIndex) void switchTo(item.id, 'trigger')
              }}>
              <span className="w-5 shrink-0 text-muted-foreground tabular-nums">{index + 1}</span>
              <span className="min-w-0 flex-1 truncate">{item.preview || `${index + 1}/${group.length}`}</span>
              <span className="w-4 shrink-0">{index === activeIndex && <Check size={14} />}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <button
        ref={nextRef}
        type="button"
        data-sibling-nav="next"
        className="flex size-4.5 items-center justify-center rounded transition-colors hover:bg-muted hover:text-foreground"
        onClick={() => void handleSwitch(1)}
        aria-label={t('common.next')}>
        <ChevronRight size={12} />
      </button>
    </div>
  )
}

export default SiblingNavigator
