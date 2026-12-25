import { contextBridge, ipcRenderer } from 'electron'

import { DATABASE_UPGRADE_COMPLETED_CHANNEL, type DatabaseUpgradeBridge } from '@shared/types/databaseUpgrade'

const completion = new Promise<void>((resolve) => ipcRenderer.once(DATABASE_UPGRADE_COMPLETED_CHANNEL, () => resolve()))
contextBridge.exposeInMainWorld('databaseUpgrade', { whenComplete: () => completion } satisfies DatabaseUpgradeBridge)
