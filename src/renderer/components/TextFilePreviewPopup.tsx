import { lazy, Suspense, useCallback } from 'react'

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'

const FileEditor = lazy(() => import('@renderer/components/FileEditor'))

interface OwnProps {
  text: string
  title: string
  extension?: string
  // Opener captured at show() time so focus can return to the attachment card.
  // Radix would otherwise return to <body> when the opener wasn't focused at
  // mount (mouse open) or when the exit-phase unmount beats its restore.
  // Per-instance prop (not module state) so the single-flight second show()
  // returning the first promise cannot overwrite the first opener.
  opener?: HTMLElement | null
}

type Props = OwnProps & PopupInjectedProps<void>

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
              <div
                tabIndex={0}
                role="document"
                aria-label={title}
                className="h-full overflow-auto focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset">
                <FileEditor className="h-full" readOnly value={text} fileName={`${title}.${extension}`} />
              </div>
            </Suspense>
          ) : (
            <div
              tabIndex={0}
              role="document"
              aria-label={title}
              className="h-full cursor-text overflow-auto px-5 py-4 text-sm whitespace-pre text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset">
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
 * Captures the opener so focus returns to the attachment card on close.
 * Callers fire-and-forget (`void show(...)`), so the restore lives here —
 * the returned promise settles on close and the finally runs then.
 */
const TextFilePreviewPopup = {
  show: async (text: string, title: string, extension?: string): Promise<void> => {
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const opener = active instanceof HTMLElement && !active.closest('[data-slot="dialog-content"]') ? active : null
    try {
      await TextFilePreviewPopupHandle.show({ text, title, extension, opener })
    } finally {
      // Radix onCloseAutoFocus already restores synchronously; this covers
      // the exit-phase unmount beating it. Local to this call, so a
      // single-flight duplicate show() cannot steal or clear it.
      if (opener?.isConnected) {
        opener.focus({ preventScroll: true })
      }
    }
  },
  hide: (): void => TextFilePreviewPopupHandle.hide()
}

export default TextFilePreviewPopup
