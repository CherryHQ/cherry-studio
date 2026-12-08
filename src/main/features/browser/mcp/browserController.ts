import type { BrowserDownloadManager } from '../download/BrowserDownloadManager'
import type { NativeBrowserHistoryBridge } from '../history/NativeBrowserHistoryBridge'
import type { BrowserPageController } from './BrowserPageController'
import type { CdpBrowserController } from './controller'

export type BrowserController = Pick<
  CdpBrowserController,
  'fetch' | 'execute' | 'screenshot' | 'takeNewTabId' | 'listTabs' | 'dispose' | 'validateUrl'
> &
  Partial<Pick<CdpBrowserController, 'switchTab' | 'closeTab' | 'reset'>> &
  Pick<BrowserPageController, 'getSession' | 'open'> & {
    readonly signal?: AbortSignal
    getDownloadManager?: () => BrowserDownloadManager
    getHistoryBridge?: () => NativeBrowserHistoryBridge
    takeHostEvents?: (tabId: string) => Record<string, unknown>
    assertAvailable?: () => void
    beginTool?: (signal: AbortSignal) => void
    finishTool?: () => void
  }
