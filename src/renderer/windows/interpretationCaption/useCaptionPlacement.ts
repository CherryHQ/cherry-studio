import { type RefObject, useLayoutEffect, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { CaptionWindowPlacement } from '@shared/ai/interpretation'

const logger = loggerService.withContext('InterpretationCaption')

/** Keeps the window as large as `content` and the strip beside it. Undefined until the main process has placed it. */
export function useCaptionPlacement(
  content: RefObject<HTMLElement | null>,
  { width, stripHeight }: { readonly width?: number; readonly stripHeight: number }
): CaptionWindowPlacement | undefined {
  const [placement, setPlacement] = useState<CaptionWindowPlacement>()
  useIpcOn('ai.interpretation.caption_window.placed', setPlacement)

  useLayoutEffect(() => {
    const element = content.current
    if (!element) return
    const observer = new ResizeObserver(() => {
      ipcApi
        .request('ai.interpretation.caption_window.set_layout', { width, height: element.offsetHeight, stripHeight })
        .then((placed) => placed && setPlacement(placed))
        .catch((error: unknown) => logger.error('Failed to size the caption window', error as Error))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [content, width, stripHeight])

  return placement
}
