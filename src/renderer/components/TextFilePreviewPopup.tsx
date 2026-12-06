import { lazy, Suspense, useCallback } from 'react'

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'

const FileEditor = lazy(() => import('@renderer/components/FileEditor'))

// Opener captured at show() time so focus can return to the attachment card.
// Radix would otherwise return to <body> when the opener wasn't focused at
// mount (mouse open) or when the exit-phase unmount beats its restore.
let lastTextPreviewOpener: HTMLElement | null = null

interface OwnProps {
  text: string
  title: string
  extension?: string
}

type Props = OwnProps & PopupInjectedProps<void>

const PopupContainer: React.FC<Props> = ({ text, title, extension, open, resolve }) => {
  const handleCloseAutoFocus = useCallback((event: Event) => {
    if (lastTextPreviewOpener?.isConnected) {
      event.preventDefault()
      lastTextPreviewOpener.focus({ preventScroll: true })
    }
  }, [])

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
    lastTextPreviewOpener =
      active instanceof HTMLElement && !active.closest('[data-slot="dialog-content"]') ? active : null
    try {
      await TextFilePreviewPopupHandle.show({ text, title, extension })
    } finally {
      // Radix onCloseAutoFocus already restores synchronously; this covers
      // the exit-phase unmount beating it or the opener ref going stale.
      if (lastTextPreviewOpener?.isConnected) {
        lastTextPreviewOpener.focus({ preventScroll: true })
      }
      lastTextPreviewOpener = null
    }
  },
  hide: (): void => TextFilePreviewPopupHandle.hide()
}

export default TextFilePreviewPopup
