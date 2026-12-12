import '@renderer/assets/styles/index.css'
import '@renderer/assets/styles/tailwind.css'
import { createRoot } from 'react-dom/client'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { importLegacyPluginSettings } from '@renderer/services/plugins/uiPluginRegistry'
import { prepareWindow } from '@renderer/windows/prepareWindow'

import MainApp from './MainApp'

try {
  await prepareWindow({ preference: 'all', appEdition: true })
  await importLegacyPluginSettings()
  createRoot(document.getElementById('root') as HTMLElement).render(<MainApp />)
} catch (error) {
  loggerService.withContext('MainWindow').error('Could not initialize the main screen', error as Error)
  await ipcApi.request('window.main.report_startup_state', 'failed')
}
