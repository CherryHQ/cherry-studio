import type { TabTransfer } from '@shared/types/tabTransfer'

export type MainWindowInitData =
  | {
      kind: 'navigation'
      to: string
      requestId: number
    }
  | {
      /** Re-attach a detached tab when the main window is rebuilt around it (see openTabInMainWindow). */
      kind: 'tab-attach'
      tab: TabTransfer
      requestId: number
    }
