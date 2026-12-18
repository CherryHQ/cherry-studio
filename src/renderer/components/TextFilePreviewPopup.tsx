import { lazy, Suspense, useCallback } from 'react'

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'

const FileEditor = lazy(() => import('@renderer/components/FileEditor'))

interface OwnProps {
  text: string
  title: string
  extension?: string
  // Opener captured at the initiating click (MessageAttachments) and threaded
  // through previewFile -> preview before any async work, so focus returns to
  // the attachment card. Radix would otherwise return to <body> when the opener
  // wasn't focused at mount (mouse open) or when the exit-phase unmount beats it.
  // Per-instance prop (not module state) so the single-flight second show()
  // returning the first promise cannot overwrite the first opener.
  opener?: HTMLElement | null
}

type Props = OwnProps & PopupInjectedProps<void>

function captureActiveOpener(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement
  return active instanceof HTMLElement && active !== document.body && !active.closest('[data-slot="dialog-content"]')
    ? active
    : null
}

const PopupContainer: React.FC<Props> = ({ text, title, extension, opener, open, resolve }) => {
  const handleCloseAutoFocus = useCallback(
    (event: Event) => {
      if (opener?.isConnected) {
        event.preventDefault()
        opener.focus({ preventScroll: true })
      }
    },
    [opener]
  )

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && resolve()}>
      <DialogContent
        className="h-[80dvh] max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:max-w-[700px]"
        onCloseAutoFocus={handleCloseAutoFocus}>
        <DialogHeader className="border-b border-border-subtle pt-5 pr-14 pb-4 pl-5">
          <DialogTitle title={title} className="truncate">
            {title}
          </DialogTitle>
        </DialogHeader>
        <div className="min-h-0 overflow-hidden">
          {extension !== undefined ? (
            <Suspense fallback={null}>
              <FileEditor className="h-full" readOnly value={text} fileName={`${title}.${extension}`} />
            </Suspense>
          ) : (
            <div
              tabIndex={0}
              role="document"
              aria-label={title}
              className="m-[3px] h-[calc(100%-6px)] cursor-text overflow-auto px-5 py-4 text-sm whitespace-pre text-foreground">
              {text}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

const TextFilePreviewPopupHandle = createPopup<OwnProps, void>(PopupContainer)

/**
 * Adapter preserving the popup's positional call form `show(text, title, extension?)`
 * over the createPopup handle, whose `show` takes a single props object.
 *
 * Prefer passing the initiating button as `opener`: path resolution, file
 * reading and the lazy editor import all await before the dialog mounts, and
 * focus may move meanwhile. Without it, fall back to whatever is focused now
 * (still before the dialog mounts). Callers fire-and-forget (`void show(...)`),
 * so the restore lives here — the returned promise settles on close and the
 * finally runs then.
 */
const TextFilePreviewPopup = {
  show: async (text: string, title: string, extension?: string, opener?: HTMLElement | null): Promise<void> => {
    const resolvedOpener = opener?.isConnected ? opener : captureActiveOpener()
    try {
      await TextFilePreviewPopupHandle.show({ text, title, extension, opener: resolvedOpener })
    } finally {
      // Radix onCloseAutoFocus already restores synchronously; this covers
      // the exit-phase unmount beating it. Local to this call, so a
      // single-flight duplicate show() cannot steal or clear it. Only restore
      // when focus was actually dropped, never steal a deliberate target.
      if (
        resolvedOpener?.isConnected &&
        (document.activeElement === document.body || document.activeElement === null)
      ) {
        resolvedOpener.focus({ preventScroll: true })
      }
    }
  },
  hide: (): void => TextFilePreviewPopupHandle.hide()
}

export default TextFilePreviewPopup
