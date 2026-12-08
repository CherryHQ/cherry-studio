import '@renderer/assets/styles/index.css'
import '@renderer/assets/styles/tailwind.css'
import i18n from 'i18next'
import { createRoot } from 'react-dom/client'
import { I18nextProvider, initReactI18next } from 'react-i18next'

import en from '@renderer/i18n/locales/en-us.json'
import CherryInOauth from '@renderer/pages/settings/ProviderSettings/ProviderSpecific/CherryInOauth'

import { loggerService } from '@logger'
loggerService.initWindowSource('main')
await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false, interpolation: { escapeValue: false } })

const q = new URLSearchParams(location.search)
if (q.get('theme') === 'dark') document.documentElement.classList.add('dark')
createRoot(document.getElementById('root')!).render(
  <I18nextProvider i18n={i18n}>
    <div style={{ width: 520, padding: 16 }}>
      <CherryInOauth providerId="cherryin" />
    </div>
  </I18nextProvider>
)
;(window as any).__ready = true
