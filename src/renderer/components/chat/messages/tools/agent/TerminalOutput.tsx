import Ansi from 'ansi-to-react'
import { memo, useLayoutEffect, useMemo, useRef } from 'react'

import { useTheme } from '@renderer/hooks/useTheme'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

import type { TerminalReading } from '../../blocks/MessagePartsContext'
import { colorizeShellOutput, shellColorPalettes } from '../shared/terminalOutputHelpers'
import { TerminalContainer } from './TerminalChrome'

export { TerminalContainer, TerminalMetadataBadges } from './TerminalChrome'

interface TerminalOutputProps {
  content: string
  streaming?: boolean
  reading?: TerminalReading
  commandMode?: boolean
  maxHeight?: string
  className?: string
}

export const TerminalOutput = memo(function TerminalOutput({
  content,
  streaming = false,
  reading,
  commandMode = false,
  maxHeight = '15rem',
  className
}: TerminalOutputProps) {
  const { theme } = useTheme()
  const isDark = theme !== ThemeMode.light
  const palette = isDark ? shellColorPalettes.dark : shellColorPalettes.light
  const colorized = useMemo(() => colorizeShellOutput(content, commandMode, palette), [content, commandMode, palette])

  const viewport = useRef<HTMLDivElement>(null)
  const previousBottom = useRef<number | null>(null)

  useLayoutEffect(() => {
    const node = viewport.current
    if (!node || !reading) return
    if (reading.scrollTop !== undefined) {
      node.scrollTop = reading.scrollTop
      previousBottom.current = Math.max(0, node.scrollHeight - node.clientHeight)
    }
    return () => {
      const bottom = previousBottom.current
      reading.scrollTop = bottom !== null && node.scrollTop >= bottom - 1 ? undefined : node.scrollTop
    }
  }, [reading])

  useLayoutEffect(() => {
    if (reading) reading.shown = content.length
    const node = viewport.current
    const bottom = previousBottom.current
    if (!node || (!streaming && bottom === null)) return

    // A scroll event can arrive after the next chunk. Check the reader's position against the previous layout.
    const nextBottom = Math.max(0, node.scrollHeight - node.clientHeight)
    if (bottom === null || node.scrollTop >= bottom - 1) node.scrollTop = nextBottom
    previousBottom.current = streaming ? nextBottom : null
  }, [content, streaming, reading])

  return (
    <TerminalContainer ref={viewport} className={className} style={{ maxHeight }}>
      <Ansi>{colorized}</Ansi>
    </TerminalContainer>
  )
})
