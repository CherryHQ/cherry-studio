import type { Tab, TabsContextValue } from '@renderer/hooks/tab'

export const LAUNCHPAD_URL = '/app/launchpad'

export function openLaunchpadInNewTab(title: string, openTab: TabsContextValue['openTab']): void {
  openTab(LAUNCHPAD_URL, { title, forceNew: true, position: 'end' })
}

export function openLaunchpadInTab(
  tab: Tab | undefined,
  title: string,
  updateTab: TabsContextValue['updateTab']
): void {
  if (!tab || tab.url === LAUNCHPAD_URL) return

  updateTab(tab.id, {
    type: 'route',
    url: LAUNCHPAD_URL,
    title,
    icon: undefined,
    iconFallback: undefined,
    metadata: {},
    savedState: undefined
  })
}
