import { useEffect } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'

const logger = loggerService.withContext('InterpretationCaption')

/** Marks an element that only arranges others. Where it is on top, the window shows nothing. */
export const SEE_THROUGH = { 'data-see-through': true }

const showsNothing = (target: EventTarget | null) =>
  target === document.documentElement ||
  target === document.body ||
  (target instanceof Element && target.hasAttribute('data-see-through'))

/**
 * Hands clicks to the application behind wherever the window shows nothing. The window keeps hearing where the
 * pointer is, so it takes clicks again as soon as the pointer reaches something.
 */
export function useClickThrough(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    let passing = false
    const pass = (next: boolean) => {
      if (next === passing) return
      passing = next
      ipcApi
        .request('ai.interpretation.caption_window.pass_clicks', next)
        .catch((error: unknown) => logger.error('Failed to change who gets the clicks', error as Error))
    }
    const follow = ({ buttons, target }: MouseEvent) => {
      // Whoever drags a slider or selects text may leave it, and still has to let go of it here.
      if (buttons === 0) pass(showsNothing(target))
    }
    // Touch does not announce itself, so away from the pointer the window takes everything.
    const leave = () => pass(false)

    document.addEventListener('mousemove', follow)
    // Also when something appears or goes away under a pointer that rests.
    document.addEventListener('mouseover', follow)
    document.documentElement.addEventListener('mouseleave', leave)
    return () => {
      document.removeEventListener('mousemove', follow)
      document.removeEventListener('mouseover', follow)
      document.documentElement.removeEventListener('mouseleave', leave)
      pass(false)
    }
  }, [enabled])
}
