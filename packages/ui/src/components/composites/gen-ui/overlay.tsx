import { Ellipsis } from 'lucide-react'
import { createContext, type ReactNode, useMemo, useRef, useState } from 'react'

import type { GenUiDocument } from '@cherrystudio/gen-ui-protocol'
import { Button } from '@cherrystudio/ui/components/primitives/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger
} from '@cherrystudio/ui/components/primitives/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui/components/primitives/popover'

import { GenUiContext, useGenUi } from './context'
import { genUiLayouts } from './layout'

export const MenuContext = createContext(false)

export function Overlay({
  id,
  label,
  menu,
  compact,
  children
}: {
  id: string
  label: string
  menu?: boolean
  compact?: boolean
  children?: ReactNode
}) {
  const context = useGenUi()
  const { document, root, interactive } = context
  const [owner, setOwner] = useState<GenUiDocument>()
  const open = interactive && owner !== undefined && owner === document
  if (owner && !open) setOwner(undefined)
  const control = { open, onOpenChange: (show: boolean) => setOwner(show ? document : undefined) }
  const anchor = useRef<HTMLButtonElement>(null)
  const bodyContext = useMemo(
    () => (open && context.layout !== genUiLayouts.flow ? { ...context, layout: genUiLayouts.flow } : context),
    [context, open]
  )
  const body = <GenUiContext value={bodyContext}>{children}</GenUiContext>
  const trigger = (
    <Button
      ref={anchor}
      type="button"
      data-gen-ui-trigger={id}
      variant={compact ? 'ghost' : 'outline'}
      aria-label={compact ? label : undefined}
      size="sm"
      disabled={!interactive}
      className={compact ? 'size-6 shrink-0 p-0' : 'w-fit max-w-full wrap-anywhere whitespace-normal'}>
      {compact ? <Ellipsis aria-hidden className="size-4" /> : label}
    </Button>
  )

  // Let Radix handle an unchanged trigger, including clicks outside the overlay.
  // A replacement frame can move the same control under a new parent.
  function restoreFocus(event: Event) {
    const container = root?.current
    if (!container || (anchor.current?.isConnected && !anchor.current.disabled)) return
    event.preventDefault()
    const replacement = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-gen-ui-trigger]:enabled')).find(
      (node) => node.dataset.genUiTrigger === id
    )
    const target =
      replacement ??
      container.querySelector<HTMLElement>(
        'button:enabled, input:enabled, textarea:enabled, [tabindex="0"]:not(:disabled)'
      ) ??
      container
    target.focus()
  }
  if (menu)
    return (
      <DropdownMenu {...control}>
        <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        {open && (
          <DropdownMenuContent
            onCloseAutoFocus={restoreFocus}
            className="max-w-[min(20rem,var(--radix-dropdown-menu-content-available-width))]">
            <MenuContext value={true}>{body}</MenuContext>
          </DropdownMenuContent>
        )}
      </DropdownMenu>
    )
  return (
    <Popover {...control}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      {open && (
        <PopoverContent
          aria-label={label}
          onCloseAutoFocus={restoreFocus}
          className="flex max-h-(--radix-popover-content-available-height) max-w-(--radix-popover-content-available-width) flex-col gap-2 overflow-y-auto overscroll-contain">
          {body}
        </PopoverContent>
      )}
    </Popover>
  )
}
