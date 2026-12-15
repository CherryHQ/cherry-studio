import { type ReactNode, useLayoutEffect, useState } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { ContextKeyRegisterContext, ContextKeyStoreContext, rendererPlatform } from '@renderer/hooks/command'
import { ContextKeyStore } from '@renderer/services/command'

export function CommandContextKeyProvider({ children }: { children: ReactNode }) {
  const [quick] = usePreference('feature.quick_assistant.enabled')
  const [selection] = usePreference('feature.selection.enabled')
  const [screenshot] = usePreference('feature.screenshot.enabled')
  const [store] = useState(
    () =>
      new ContextKeyStore(
        new Map<string, string | boolean>([
          ['platform', rendererPlatform],
          ['feature.quick_assistant.enabled', quick],
          ['feature.selection.enabled', selection],
          ['feature.screenshot.enabled', screenshot]
        ])
      )
  )
  useLayoutEffect(() => {
    store.set('feature.quick_assistant.enabled', quick)
    store.set('feature.selection.enabled', selection)
    store.set('feature.screenshot.enabled', screenshot)
  }, [quick, selection, screenshot, store])
  return (
    <ContextKeyRegisterContext value={store.register}>
      <ContextKeyStoreContext value={store}>{children}</ContextKeyStoreContext>
    </ContextKeyRegisterContext>
  )
}
