import { application } from '@application'
import { type WindowInfo, WindowType } from '@main/core/window/types'

function isLiveSubWindow(
  windowManager: ReturnType<typeof application.get<'WindowManager'>>,
  window: WindowInfo
): boolean {
  if (window.isVisible || window.isFocused) return true
  const browserWindow = windowManager.getWindow?.(window.id)
  return Boolean(browserWindow && !browserWindow.isDestroyed() && browserWindow.isMinimized())
}

/**
 * Windows running a full TabsProvider: every Main window, plus live SubWindows (visible, focused,
 * or minimized — excluding hidden pooled standbys). Single definition on purpose — notification
 * delivery and conversation-navigation ownership must agree on the candidate set, or a card lands
 * in a window the navigator won't treat as owner.
 */
export function getFullChromeWindowInfos(): WindowInfo[] {
  const windowManager = application.get('WindowManager')
  return [
    ...windowManager.getWindowInfosByType(WindowType.Main),
    ...windowManager
      .getWindowInfosByType(WindowType.SubWindow)
      .filter((window) => isLiveSubWindow(windowManager, window))
  ]
}
