import type React from 'react'

import { Button, Kbd, Tooltip, type TooltipProps } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useResolvedCommand } from '@renderer/hooks/command'
import type { CommandId } from '@shared/utils/command'

export function CommandShortcut({
  command,
  className,
  hiddenWhenUnavailable = true
}: {
  command: CommandId
  className?: string
  hiddenWhenUnavailable?: boolean
}): React.ReactNode {
  const { shortcutLabel } = useResolvedCommand(command)

  if (!shortcutLabel && hiddenWhenUnavailable) {
    return null
  }

  return (
    <Kbd
      aria-hidden="true"
      className={cn('h-6 min-w-6 rounded-full bg-muted px-2 py-0 text-muted-foreground', className)}>
      {shortcutLabel}
    </Kbd>
  )
}

export function CommandHint({ command, className }: { command: CommandId; className?: string }): React.ReactNode {
  const { shortcutLabel } = useResolvedCommand(command)

  if (!shortcutLabel) {
    return null
  }

  return (
    <Kbd
      aria-hidden="true"
      className={cn(
        'shrink-0 rounded-md bg-transparent px-1 py-0 text-[11px] text-foreground-tertiary opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100',
        className
      )}>
      {shortcutLabel}
    </Kbd>
  )
}

/**
 * Label paired with its keycap, for tooltip content.
 *
 * The keycap keeps the tooltip-adapted chip surface (translucent fill, inherited high-contrast
 * text) instead of the muted menu chip, and stays `aria-hidden`; the `sr-only` copy keeps the
 * shortcut announceable through the trigger's `aria-describedby` description.
 */
export function TooltipLabelWithShortcut({
  label,
  shortcutLabel
}: {
  label: React.ReactNode
  shortcutLabel: string
}): React.ReactNode {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span>{label}</span>
      <Kbd
        aria-hidden="true"
        className="rounded-sm px-1.5 py-0.5 text-[11px] leading-none [[data-slot=tooltip-content]_&]:text-inherit dark:[[data-slot=tooltip-content]_&]:bg-neutral-900/10">
        {shortcutLabel}
      </Kbd>
      <span className="sr-only">{shortcutLabel}</span>
    </span>
  )
}

export function CommandTooltip({
  command,
  children,
  label,
  shortcutOnly = false,
  ...tooltipProps
}: {
  command: CommandId
  children: React.ReactNode
  label?: React.ReactNode
  shortcutOnly?: boolean
} & Omit<TooltipProps, 'children' | 'content' | 'title'>): React.ReactNode {
  const resolved = useResolvedCommand(command)
  const tooltipLabel = label ?? resolved.label
  const content = resolved.shortcutLabel ? (
    <TooltipLabelWithShortcut label={tooltipLabel} shortcutLabel={resolved.shortcutLabel} />
  ) : shortcutOnly ? undefined : (
    tooltipLabel
  )

  return (
    <Tooltip content={content} {...tooltipProps}>
      {children}
    </Tooltip>
  )
}

export function CommandButton({
  command,
  className,
  children
}: {
  command: CommandId
  className?: string
  children?: React.ReactNode
}): React.ReactNode {
  const resolved = useResolvedCommand(command)

  return (
    <CommandTooltip command={command}>
      <Button className={className} disabled={!resolved.enabled} onClick={resolved.execute}>
        {children ?? resolved.label}
      </Button>
    </CommandTooltip>
  )
}
