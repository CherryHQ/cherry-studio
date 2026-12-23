import type { Draggable, KeyboardSensorOptions } from '@dnd-kit/dom'
import { PointerActivationConstraints } from '@dnd-kit/dom'
import { DragDropProvider, KeyboardSensor, PointerSensor, useDragDropManager } from '@dnd-kit/react'
import { type ComponentProps, useEffect, useRef } from 'react'

function preventActivation(event: PointerEvent, source: Draggable) {
  // macOS turns Control-click into a context menu.
  if (event.ctrlKey) return true
  // PointerSensor checks that the target is an Element before it calls this.
  const target = event.target as Element
  // A nested list inside the marked region stays draggable: the marker only guards rows that contain it.
  const noDnd = target.closest('[data-no-dnd]')
  if (noDnd && source.element?.contains(noDnd)) return true
  // The row itself is a button (nav item, launchpad tile), so a press on it must still drag.
  if (target.closest('[data-dnd-row-control]')) return false
  return PointerSensor.defaults.preventActivation?.(event, source) ?? false
}

function activationConstraints(event: PointerEvent) {
  if (event.pointerType === 'touch') {
    return [new PointerActivationConstraints.Delay({ value: 250, tolerance: 5 })]
  }
  // The library default also activates after a 200ms hold, which would swallow a slow click on a row.
  return [new PointerActivationConstraints.Distance({ value: 8 })]
}

const POINTER_SENSOR = PointerSensor.configure({ activationConstraints, preventActivation })

const SENSORS = [POINTER_SENSOR, KeyboardSensor]

const BUTTON_HANDLE_KEYBOARD_OPTIONS: KeyboardSensorOptions = {
  keyboardCodes: { ...KeyboardSensor.defaults.keyboardCodes, start: ['Space'], end: ['Space', 'Tab'] }
}

class ButtonHandleKeyboardSensor extends KeyboardSensor {
  private detachAbortListener?: () => void

  // The registry reuses the sensor, so apply the defaults to each handle.
  override bind(source: Draggable, options = BUTTON_HANDLE_KEYBOARD_OPTIONS): () => void {
    return super.bind(source, options)
  }

  protected override handleStart(event: KeyboardEvent, source: Draggable, options: KeyboardSensorOptions | undefined) {
    super.handleStart(event, source, options)
    // Feedback stops the operation on resize without calling the sensor's handleEnd.
    const signal = this.manager.dragOperation.controller?.signal
    if (!signal || signal.aborted) return this.cleanup()

    const cleanup = () => this.cleanup()
    signal.addEventListener('abort', cleanup, { once: true })
    this.detachAbortListener = () => signal.removeEventListener('abort', cleanup)
  }

  protected override cleanup() {
    this.detachAbortListener?.()
    this.detachAbortListener = undefined
    super.cleanup()
  }

  protected override handleKeyDown(
    event: KeyboardEvent,
    source: Draggable,
    options: KeyboardSensorOptions | undefined
  ) {
    const { status, controller, source: activeSource } = this.manager.dragOperation
    if (status.idle || status.dropped || !controller || controller.signal.aborted || activeSource?.id !== source.id) {
      this.cleanup()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    super.handleKeyDown(event, source, options)
  }
}

/**
 * Space picks up a button handle. Enter activates it only outside a keyboard drag.
 * Pass these as the draggable's `sensors`, which replace the root's sensors for that draggable.
 */
export const BUTTON_HANDLE_DRAG_SENSORS = [POINTER_SENSOR, ButtonHandleKeyboardSensor]

/**
 * Pointer capture hides the gesture from the row, so a long-press timer it holds (Radix ContextMenu)
 * would fire after the finger moved or lifted and open a modal menu. The timer clears on `pointermove`.
 */
function releaseRowLongPress(activatorEvent: Event | null) {
  if (!(activatorEvent instanceof PointerEvent) || activatorEvent.pointerType === 'mouse') return

  const { target, pointerType, clientX, clientY } = activatorEvent
  target?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType, clientX, clientY }))
}

/**
 * An overlay that steals focus without hiding the page (Windows `Win+Shift+S`) swallows the
 * `pointerup`, so the dragged item would stay glued to the cursor, swallowing every later click.
 */
function CancelDragOnWindowBlur({ onHiddenDragEnd }: { onHiddenDragEnd: NonNullable<DragDropRootProps['onDragEnd']> }) {
  const manager = useDragDropManager()
  const onHiddenDragEndRef = useRef(onHiddenDragEnd)

  useEffect(() => {
    onHiddenDragEndRef.current = onHiddenDragEnd
  }, [onHiddenDragEnd])

  useEffect(() => {
    if (!manager) return

    const cancelDrag = () => {
      try {
        manager.actions.stop({ canceled: true })
      } finally {
        // Sensors stay attached after an outside stop, and only they know about a press that has not activated.
        manager.sensors.forEach((sensor) => sensor.destroy())
      }
    }

    window.addEventListener('blur', cancelDrag)
    return () => {
      window.removeEventListener('blur', cancelDrag)
      // Activity disconnects the provider's monitor before this cleanup cancels the hidden drag.
      const unsubscribe = manager.monitor.addEventListener('dragend', onHiddenDragEndRef.current)
      try {
        cancelDrag()
      } finally {
        unsubscribe()
      }
    }
  }, [manager])

  return null
}

export type DragDropRootProps = Omit<ComponentProps<typeof DragDropProvider>, 'sensors'>

/**
 * `DragDropProvider` with the app's pointer and keyboard sensors, window-blur cancel,
 * and release of row long-press menus once a touch drag moves.
 */
export function DragDropRoot({ children, onDragStart, onDragMove, onDragEnd, ...props }: DragDropRootProps) {
  const longPressReleased = useRef(false)
  const handleDragEnd: NonNullable<DragDropRootProps['onDragEnd']> = (event, manager) => {
    releaseRowLongPress(event.operation.activatorEvent)
    onDragEnd?.(event, manager)
  }

  return (
    <DragDropProvider
      {...props}
      sensors={SENSORS}
      onDragStart={(event, manager) => {
        longPressReleased.current = false
        onDragStart?.(event, manager)
      }}
      onDragMove={(event, manager) => {
        // Holding still keeps the long-press menu: only real movement gets here.
        if (!longPressReleased.current) {
          longPressReleased.current = true
          releaseRowLongPress(event.operation.activatorEvent)
        }
        onDragMove?.(event, manager)
      }}
      onDragEnd={handleDragEnd}>
      <CancelDragOnWindowBlur onHiddenDragEnd={handleDragEnd} />
      {children}
    </DragDropProvider>
  )
}
