import type { FC } from 'react'

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { ThemeProvider } from '@renderer/components/ThemeProvider'
import { WindowFatalFallback } from '@renderer/components/WindowFatalFallback'
import { useCustomCss } from '@renderer/hooks/useCustomCss'
import { useLanguageSync } from '@renderer/hooks/useLanguageSync'

import CaptionWindow from './CaptionWindow'

function InterpretationCaptionRuntime(): null {
  useLanguageSync()
  useCustomCss()
  return null
}

const InterpretationCaptionApp: FC = () => {
  return (
    <ErrorBoundary fallbackComponent={WindowFatalFallback}>
      <ThemeProvider>
        <InterpretationCaptionRuntime />
        <CaptionWindow />
      </ThemeProvider>
    </ErrorBoundary>
  )
}

export default InterpretationCaptionApp
