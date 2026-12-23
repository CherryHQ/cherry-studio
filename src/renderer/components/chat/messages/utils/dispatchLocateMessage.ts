import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'

import type { MessageListRuntime } from '../types'

export const LOCATE_HIGHLIGHT_DELAY_MS = 500

/** Animate one located message or a contiguous report turn as a single surface. */
export function highlightLocatedMessages(elements: HTMLElement[]) {
  elements.forEach((element, index) => {
    const classes = ['animation-locate-highlight']
    if (index === 0) classes.push('rounded-t-[10px]')
    if (index === elements.length - 1) classes.push('rounded-b-[10px]')
    const finish = (event: AnimationEvent) => {
      if (event.target !== element || event.animationName !== 'animation-locate-highlight') return
      element.classList.remove(...classes)
      element.removeEventListener('animationend', finish)
      element.removeEventListener('animationcancel', finish)
    }
    element.classList.add(...classes)
    element.addEventListener('animationend', finish)
    element.addEventListener('animationcancel', finish)
  })
}

// A smooth in-list navigation runs for dozens of frames and virtua only mounts
// the destination as the viewport approaches it, so the locate subscriber (the
// target's MessageGroup / MessageFrame) may not exist yet when the scroll
// starts. Waiting a bounded number of frames covers the longest smooth
// navigation plus the mount, without leaving a dangling loop when the target
// never materializes (deleted message, topic switched away).
const LOCATE_SUBSCRIBER_WAIT_FRAMES = 120

/**
 * Scroll the virtualized list to `messageId`'s group, then deliver the locate
 * event (sibling selection + highlight) once its subscriber is mounted.
 * Without a runtime the event is emitted immediately for non-virtualized hosts.
 */
export function dispatchLocateMessage(
  runtime: Pick<MessageListRuntime, 'locateMessage'> | null,
  messageId: string,
  highlight?: boolean
): void {
  const eventName = EVENT_NAMES.LOCATE_MESSAGE + ':' + messageId
  if (!runtime) {
    void EventEmitter.emit(eventName, highlight)
    return
  }

  runtime.locateMessage(messageId)
  let remainingFrames = LOCATE_SUBSCRIBER_WAIT_FRAMES
  const deliver = (): void => {
    if (EventEmitter.listenerCount(eventName) > 0) {
      void EventEmitter.emit(eventName, highlight)
      return
    }
    remainingFrames -= 1
    if (remainingFrames <= 0) return
    requestAnimationFrame(deliver)
  }
  requestAnimationFrame(deliver)
}
