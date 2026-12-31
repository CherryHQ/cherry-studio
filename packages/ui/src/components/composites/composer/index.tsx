import { cva, type VariantProps } from 'class-variance-authority'
import { ArrowUp } from 'lucide-react'
import * as React from 'react'

import { Button } from '@cherrystudio/ui/components/primitives/button'
import * as Textarea from '@cherrystudio/ui/components/primitives/textarea'
import type { TextareaInputProps } from '@cherrystudio/ui/components/primitives/textarea'
import { cn } from '@cherrystudio/ui/lib/utils'

type ComposerSize = 'default' | 'sm'
type ComposerLayout = 'stacked' | 'inline'

interface ComposerContextValue {
  disabled: boolean
  canSubmit: boolean
  size: ComposerSize
  layout: ComposerLayout
  onSubmit?: () => void
}

const ComposerContext = React.createContext<ComposerContextValue>({
  disabled: false,
  canSubmit: true,
  size: 'default',
  layout: 'stacked'
})

const composerVariants = cva(
  [
    'group/composer relative flex w-full min-w-0 border border-border bg-composer-surface transition-[color,border-color,box-shadow]',
    'has-[[data-slot=composer-input]:focus-visible]:border-ring has-[[data-slot=composer-input]:focus-visible]:outline-3',
    'has-[[data-slot=composer-input][aria-invalid=true]]:border-destructive has-[[data-slot=composer-input][aria-invalid=true]]:ring-destructive/20 dark:has-[[data-slot=composer-input][aria-invalid=true]]:ring-destructive/40',
    'data-[disabled=true]:opacity-60'
  ],
  {
    variants: {
      size: {
        default: 'rounded-2xl',
        sm: 'rounded-xl'
      },
      layout: {
        stacked: 'flex-col',
        inline: 'flex-row items-end gap-2'
      }
    },
    compoundVariants: [
      { layout: 'inline', size: 'default', className: 'p-2.5' },
      { layout: 'inline', size: 'sm', className: 'p-2' }
    ],
    defaultVariants: {
      size: 'default',
      layout: 'stacked'
    }
  }
)

export interface ComposerProps
  extends Omit<React.ComponentProps<'div'>, 'onSubmit'>, VariantProps<typeof composerVariants> {
  /** Disables the composer surface, input, and default submit action. */
  disabled?: boolean
  /** Controls whether Cmd/Ctrl+Enter and `ComposerSubmit` can fire `onSubmit`. */
  canSubmit?: boolean
  /** Invoked by Cmd/Ctrl+Enter in `ComposerInput` and by `ComposerSubmit`. */
  onSubmit?: () => void
}

/**
 * Branded lightweight composer shell for comment boxes, reply drafts, and plugin inputs.
 * Owns `--composer-surface`, focus border/halo, auto-sizing input spacing, and action slots.
 */
function Composer({
  className,
  size = 'default',
  layout = 'stacked',
  disabled = false,
  canSubmit = true,
  onSubmit,
  onClick,
  ...props
}: ComposerProps) {
  const resolvedSize: ComposerSize = size ?? 'default'
  const resolvedLayout: ComposerLayout = layout ?? 'stacked'

  const contextValue = React.useMemo<ComposerContextValue>(
    () => ({
      disabled,
      canSubmit,
      size: resolvedSize,
      layout: resolvedLayout,
      onSubmit
    }),
    [canSubmit, disabled, onSubmit, resolvedLayout, resolvedSize]
  )

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    onClick?.(event)
    if (event.defaultPrevented || disabled) return
    const target = event.target as HTMLElement
    // Ignore portaled children and interactive controls inside the composer shell.
    if (
      !event.currentTarget.contains(target) ||
      target.closest('button, a, input, textarea, select, [role="button"], [contenteditable="true"]')
    ) {
      return
    }
    event.currentTarget.querySelector<HTMLTextAreaElement>('[data-slot="composer-input"]')?.focus()
  }

  return (
    <ComposerContext value={contextValue}>
      <div
        data-slot="composer"
        data-size={resolvedSize}
        data-layout={resolvedLayout}
        data-disabled={disabled ? 'true' : undefined}
        className={cn(composerVariants({ size: resolvedSize, layout: resolvedLayout }), className)}
        onClick={handleClick}
        {...props}
      />
    </ComposerContext>
  )
}

export interface ComposerHeaderProps extends React.ComponentProps<'div'> {}

function ComposerHeader({ className, ...props }: ComposerHeaderProps) {
  const { size } = React.use(ComposerContext)
  return (
    <div
      data-slot="composer-header"
      className={cn(
        'flex items-center justify-between gap-2 border-b border-border-subtle text-xs text-muted-foreground',
        size === 'sm' ? 'px-3 py-1.5' : 'px-3.5 py-2',
        className
      )}
      {...props}
    />
  )
}

export interface ComposerInputProps extends Omit<TextareaInputProps, 'size'> {}

function isImeComposing(event: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}

function ComposerInput({ className, disabled: disabledProp, onKeyDown, ...props }: ComposerInputProps) {
  const { disabled: contextDisabled, canSubmit, size, layout, onSubmit } = React.use(ComposerContext)
  const isDisabled = disabledProp ?? contextDisabled

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    onKeyDown?.(event)
    if (event.defaultPrevented || isDisabled || !canSubmit || !onSubmit || isImeComposing(event)) {
      return
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      onSubmit()
    }
  }

  return (
    <Textarea.Input
      data-slot="composer-input"
      size={size}
      disabled={isDisabled}
      onKeyDown={handleKeyDown}
      className={cn(
        'max-h-48 min-w-0 flex-1 resize-none overflow-y-auto rounded-none border-0 bg-transparent shadow-none outline-none focus-visible:border-transparent focus-visible:outline-none',
        layout === 'inline'
          ? size === 'sm'
            ? 'min-h-9 px-2 py-1.5'
            : 'min-h-11 px-2 py-1.5'
          : size === 'sm'
            ? 'min-h-11 px-3 pt-2.5 pb-1'
            : 'min-h-14 px-3.5 pt-3 pb-1.5',
        className
      )}
      {...props}
    />
  )
}

export interface ComposerFooterProps extends React.ComponentProps<'div'> {}

function ComposerFooter({ className, ...props }: ComposerFooterProps) {
  const { size } = React.use(ComposerContext)
  return (
    <div
      data-slot="composer-footer"
      className={cn(
        'flex flex-wrap items-center justify-end gap-1.5',
        size === 'sm' ? 'px-2.5 pt-1 pb-2' : 'px-3 pt-1 pb-2.5',
        className
      )}
      {...props}
    />
  )
}

export interface ComposerToolsProps extends React.ComponentProps<'div'> {}

function ComposerTools({ className, ...props }: ComposerToolsProps) {
  return (
    <div data-slot="composer-tools" className={cn('mr-auto flex flex-wrap items-center gap-1', className)} {...props} />
  )
}

export interface ComposerSubmitProps extends Omit<React.ComponentProps<typeof Button>, 'type'> {
  type?: React.ComponentProps<typeof Button>['type']
}

function ComposerSubmit({
  children,
  className,
  disabled: disabledProp,
  onClick,
  size: sizeProp,
  type = 'button',
  ...props
}: ComposerSubmitProps) {
  const { disabled: contextDisabled, canSubmit, size, onSubmit } = React.use(ComposerContext)
  const isDisabled = disabledProp ?? (contextDisabled || !canSubmit)
  const isIconOnly = children === undefined || children === null

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    onClick?.(event)
    if (event.defaultPrevented || isDisabled) return
    onSubmit?.()
  }

  if (isIconOnly) {
    return (
      <Button
        data-slot="composer-submit"
        type={type}
        size={sizeProp ?? (size === 'sm' ? 'icon-sm' : 'icon')}
        disabled={isDisabled}
        onClick={handleClick}
        className={cn('shrink-0 rounded-full', size === 'sm' ? 'size-7' : 'size-8', className)}
        {...props}>
        <ArrowUp className={size === 'sm' ? 'size-3.5' : 'size-4'} />
      </Button>
    )
  }

  return (
    <Button
      data-slot="composer-submit"
      type={type}
      size={sizeProp ?? 'sm'}
      disabled={isDisabled}
      onClick={handleClick}
      className={cn(size === 'sm' && 'h-7 text-xs', className)}
      {...props}>
      {children}
    </Button>
  )
}

export { Composer, ComposerFooter, ComposerHeader, ComposerInput, ComposerSubmit, ComposerTools, composerVariants }
