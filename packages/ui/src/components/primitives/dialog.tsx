import { composeEventHandlers } from '@radix-ui/primitive'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { useControllableState } from '@radix-ui/react-use-controllable-state'
import { XIcon } from 'lucide-react'
import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'
import { DIALOG_CLOSE_DURATION_MS } from '@cherrystudio/ui/utils'

import { Button } from './button'
import {
  dialogBackdropClassName,
  dialogCloseClassName,
  dialogSurfaceClassName,
  dialogTitleClassName
} from './dialog-styles'
import { KeyboardLayer, KeyboardLayerRoot, useKeyboardLayerState } from './keyboard-layer'
import { PortalContainerProvider, useDialogPortalContainer } from './portal-container'

function Dialog({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const [open, setOpen] = useControllableState({ prop: openProp, defaultProp: defaultOpen, onChange: onOpenChange })
  return (
    <KeyboardLayerRoot open={open}>
      <DialogPrimitive.Root data-slot="dialog" open={open} onOpenChange={setOpen} {...props} />
    </KeyboardLayerRoot>
  )
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({ container, ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  const defaultPortalContainer = useDialogPortalContainer()
  return <DialogPrimitive.Portal data-slot="dialog-portal" container={container ?? defaultPortalContainer} {...props} />
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({ className, onPointerDown, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        'fixed inset-0 z-[80]',
        dialogBackdropClassName,
        'data-[state=open]:animate-in data-[state=open]:ease-[cubic-bezier(0.16,1,0.3,1)] data-[state=open]:animation-duration-[220ms] data-[state=open]:fade-in-0',
        'data-[state=closed]:animate-out data-[state=closed]:ease-[cubic-bezier(0.4,0,1,1)] data-[state=closed]:animation-duration-[200ms] data-[state=closed]:fade-out-0',
        'fill-mode-both motion-reduce:animate-none',
        className
      )}
      onPointerDown={composeEventHandlers(onPointerDown, (event) => event.stopPropagation(), {
        checkForDefaultPrevented: false
      })}
      {...props}
    />
  )
}

type DialogContentSize = 'sm' | 'compact' | 'default' | 'lg' | 'xl'
type DialogContentMotion = 'directional' | 'fade-scale'
type DialogSurface = 'default' | 'bare'

const dialogContentSizeClass: Record<DialogContentSize, string> = {
  sm: 'sm:max-w-sm',
  compact: 'max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain sm:max-w-md',
  default: 'sm:max-w-lg',
  lg: 'sm:max-w-xl',
  xl: 'sm:max-w-[720px]'
}

type DialogContentProps = React.ComponentProps<typeof DialogPrimitive.Content> & {
  closeLabel?: string
  closeOnOverlayClick?: boolean
  /** Ignore implicit dismissal and protect the window's host-close shortcut. */
  guardDismiss?: boolean
  motion?: DialogContentMotion
  overlayClassName?: string
  showCloseButton?: boolean
  size?: DialogContentSize
  surface?: DialogSurface
}

/**
 * Close-animation duration (ms) of DialogContent. The literal
 * `data-[state=closed]:animation-duration-[200ms]` class below cannot be interpolated
 * (Tailwind needs to discover the whole class name), so this constant mirrors it and a
 * co-located test asserts they stay equal. Imperative host removal timing is defined
 * separately by DIALOG_UNMOUNT_DELAY_MS.
 */
export { DIALOG_CLOSE_DURATION_MS }

/**
 * @quirk chromium-dialog-scale-raster: Omit zoom-in-99/zoom-out-99 scale animations from DialogContent while keeping fade-scale variant name
 * @why Animating CSS scale changes Chromium compositor raster scale every frame, dropping ~60 frames (~240ms raster) on dialogs with color emoji lists
 * @revisit Re-evaluate only if Chromium stops re-rasterizing color-emoji layers on fractional scale transitions
 */
function DialogContent({
  className,
  children,
  closeLabel = 'Close',
  closeOnOverlayClick = true,
  guardDismiss = false,
  showCloseButton = true,
  motion = 'directional',
  overlayClassName,
  onPointerDown,
  onCloseAutoFocus,
  onEscapeKeyDown,
  onPointerDownOutside,
  size = 'default',
  surface = 'default',
  style,
  ref,
  ...props
}: DialogContentProps) {
  const layer = useKeyboardLayerState(props.forceMount)
  const dialogPortalContainer = useDialogPortalContainer()
  const [contentElement, setContentElement] = React.useState<HTMLDivElement | null>(null)
  const [contentZIndex, setContentZIndex] = React.useState<string>()
  const handleRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      setContentElement(node)
      if (typeof ref === 'function') {
        ref(node)
      } else if (ref) {
        ref.current = node
      }
    },
    [ref]
  )

  // Callers raise the dialog's z-index through className or style; tooltips opened later must follow it.
  React.useLayoutEffect(() => {
    if (contentElement) setContentZIndex(getComputedStyle(contentElement).zIndex)
  }, [contentElement, className, style])

  return (
    <DialogPortal data-slot="dialog-portal" forceMount={props.forceMount}>
      {/* Keep this tree stable when async flows temporarily disable overlay dismissal. */}
      <DialogPrimitive.Close asChild>
        <DialogOverlay
          className={overlayClassName}
          onClick={(event) => {
            if (guardDismiss || !closeOnOverlayClick) event.preventDefault()
          }}
        />
      </DialogPrimitive.Close>
      {/*
        Keep Content as a direct Portal child so Radix Presence receives its DOM ref and
        can retain it for the closed-state animation. Nested overlays still inherit the
        content element as their portal target from the provider inside Content.
        Tooltips portal beside Content instead: Content is the containing block for their
        fixed positioning, so overflow set by callers on Content would clip them. Each one is
        appended after Content when it opens and takes Content's z-index, so it paints above it.

        The closed-state animation duration below must equal DIALOG_CLOSE_DURATION_MS
        (above); a test enforces it. Imperative host removal timing is defined separately
        by DIALOG_UNMOUNT_DELAY_MS.
      */}
      <DialogPrimitive.Content
        ref={handleRef}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event)
          layer.onCloseAutoFocus()
        }}
        data-slot="dialog-content"
        className={cn(
          // no-drag punches the dialog's area out of any titlebar drag region it overlaps,
          // so the close button stays clickable when the dialog reaches max height (Electron).
          'fixed top-[50%] left-[50%] z-[80] w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] outline-none [-webkit-app-region:no-drag]',
          surface === 'default' && [
            dialogSurfaceClassName,
            'grid w-[calc(100%-2rem)] grid-cols-[minmax(0,1fr)] gap-4 p-5',
            showCloseButton && '[--dialog-close-space:2rem]'
          ],
          'data-[state=open]:animate-in data-[state=open]:ease-[cubic-bezier(0.16,1,0.3,1)] data-[state=open]:animation-duration-[260ms] data-[state=open]:fade-in-0',
          'data-[state=closed]:animate-out data-[state=closed]:ease-[cubic-bezier(0.4,0,1,1)] data-[state=closed]:animation-duration-[200ms] data-[state=closed]:fade-out-0',
          motion === 'directional' &&
            'data-[state=closed]:slide-out-to-bottom-4 data-[state=open]:slide-in-from-bottom-4',
          'fill-mode-both motion-reduce:animate-none',
          dialogContentSizeClass[size],
          className
        )}
        onPointerDown={composeEventHandlers(onPointerDown, (event) => event.stopPropagation(), {
          checkForDefaultPrevented: false
        })}
        onEscapeKeyDown={(event) => {
          onEscapeKeyDown?.(event)
          if (guardDismiss) event.preventDefault()
        }}
        onPointerDownOutside={(event) => {
          onPointerDownOutside?.(event)
          if (guardDismiss) event.preventDefault()
        }}
        style={{
          // Radix re-enables pointer events only on the layer whose effect registered last; a tab
          // hidden by <Activity> re-runs nested effects child-first, so the inner dialog loses its hit area.
          pointerEvents: 'auto',
          ...style
        }}
        {...props}>
        <KeyboardLayer
          releaseAfterFocusRestore={layer.releaseAfterFocusRestore}
          active={layer.active}
          guardHostClose={guardDismiss}
          element={contentElement}>
          <PortalContainerProvider
            container={contentElement}
            tooltipContainer={dialogPortalContainer}
            tooltipZIndex={contentZIndex}>
            {children}
            {showCloseButton && (
              <DialogPrimitive.Close asChild>
                <Button
                  type="button"
                  data-slot="dialog-close"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={closeLabel}
                  className={cn(dialogCloseClassName, 'absolute top-[var(--dialog-close-top,1.0625rem)] right-3.5')}>
                  <XIcon className="size-4" />
                </Button>
              </DialogPrimitive.Close>
            )}
          </PortalContainerProvider>
        </KeyboardLayer>
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-header"
      className={cn('flex min-w-0 shrink-0 flex-col gap-1 pr-[var(--dialog-close-space,0px)] text-start', className)}
      {...props}
    />
  )
}

function DialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        'flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-2 [&>button]:max-w-full [&>button]:wrap-anywhere [&>button]:whitespace-normal [&>button:not([aria-label])]:min-w-16',
        className
      )}
      {...props}
    />
  )
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title data-slot="dialog-title" className={cn(dialogTitleClassName, className)} {...props} />
}

function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn('min-w-0 text-[13px] leading-5 wrap-anywhere text-muted-foreground', className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  type DialogSurface,
  DialogTitle,
  DialogTrigger
}
