import Ansi from 'ansi-to-react'
import { memo, useMemo } from 'react'

import { useTheme } from '@renderer/hooks/useTheme'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

import { colorizeShellOutput, shellColorPalettes } from '../shared/terminalOutputHelpers'
import { TerminalContainer } from './TerminalChrome'

export { TerminalContainer, TerminalMetadataBadges } from './TerminalChrome'

interface TerminalOutputProps {
  content: string
  commandMode?: boolean
  maxHeight?: string
  className?: string
}

export const TerminalOutput = memo(function TerminalOutput({
  content,
  commandMode = false,
  maxHeight = '15rem',
  className
}: TerminalOutputProps) {
  const { theme } = useTheme()
  const isDark = theme !== ThemeMode.light
  const palette = isDark ? shellColorPalettes.dark : shellColorPalettes.light
  const colorized = useMemo(() => colorizeShellOutput(content, commandMode, palette), [content, commandMode, palette])

  return (
    <TerminalContainer className={className} style={{ maxHeight }}>
      <Ansi>{colorized}</Ansi>
    </TerminalContainer>
  )
})
