import type { ElectronAPI } from '@electron-toolkit/preload'

import type { DatabaseUpgradeBridge } from '@shared/types/databaseUpgrade'

import type { WindowApiType } from './preload'

/** you don't need to declare this in your code, it's automatically generated */
declare global {
  interface Window {
    databaseUpgrade?: DatabaseUpgradeBridge
    electron: ElectronAPI
    api: WindowApiType
  }
}
