import { lazy, Suspense } from 'react'

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'

const FileEditor = lazy(() => import('@renderer/components/FileEditor'))

interface OwnProps {
  text: string
  title: string
  extension?: string
  opener?: HTMLElement
}

type Props = OwnProps & PopupInjectedProps<void>

const PopupContainer: React.FC<Props> = ({ text, title, extension, opener, open, resolve }) => {
  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && resolve()}>
      <DialogContent
        className="h-[80dvh] max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:max-w-[700px]"
        onCloseAutoFocus={(event) => {
          if (!opener?.isConnected) return
          opener.focus({ preventScroll: true })
          if (opener.ownerDocument.activeElement === opener) event.preventDefault()
        }}>
        <DialogHeader className="border-b border-border-subtle pt-5 pr-14 pb-4 pl-5">
          <OverflowTitle title={title}>
            <DialogTitle className="truncate">{title}</DialogTitle>
          </OverflowTitle>
        </DialogHeader>
        <div className="min-h-0 overflow-hidden">
          {extension !== undefined ? (
            <Suspense fallback={null}>
              <FileEditor
                className="h-full"
                readOnly
                value={text}
                fileName={`${title}.${extension}`}
                scrollViewportLabel={title}
              />
            </Suspense>
          ) : (
            <div
              role="region"
              aria-label={title}
              tabIndex={0}
              className="h-full cursor-text overflow-auto px-5 py-4 text-sm whitespace-pre text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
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
 */
const TextFilePreviewPopup = {
  show: (text: string, title: string, extension?: string, opener?: HTMLElement): Promise<void> =>
    TextFilePreviewPopupHandle.show({ text, title, extension, opener }),
  hide: (): void => TextFilePreviewPopupHandle.hide()
}

export default TextFilePreviewPopup
