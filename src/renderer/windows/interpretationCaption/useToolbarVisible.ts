import { type FocusEvent, useEffect, useState } from 'react'

/** Long enough to notice that there are controls. */
const INTRODUCTION_MS = 5_000

/** The toolbar shows for the first moments, while the pointer is over the window, and for keyboard focus. */
export function useToolbarVisible() {
  const [introducing, setIntroducing] = useState(true)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setIntroducing(false), INTRODUCTION_MS)
    return () => clearTimeout(timer)
  }, [])

  return {
    visible: introducing || hovered || focused,
    handlers: {
      onPointerEnter: () => setHovered(true),
      onPointerLeave: () => setHovered(false),
      onFocus: (event: FocusEvent) => setFocused(event.target.matches(':focus-visible')),
      onBlur: (event: FocusEvent) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }
    }
  }
}
