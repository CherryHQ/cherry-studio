import React, { createContext, use } from 'react'

const MessageCaptureModeContext = createContext(false)

/** Marks a message-list subtree as static offscreen capture rendering so disclosures can expand without mutating interactive UI state. */
export function MessageCaptureModeProvider({
  captureMode,
  children
}: {
  captureMode: boolean
  children: React.ReactNode
}) {
  return <MessageCaptureModeContext value={captureMode}>{children}</MessageCaptureModeContext>
}

export function useIsMessageCaptureMode(): boolean {
  return use(MessageCaptureModeContext)
}
