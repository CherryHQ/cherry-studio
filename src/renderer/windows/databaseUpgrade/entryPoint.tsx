import '@renderer/assets/styles/font.css'
import '@renderer/assets/styles/tailwind.css'
import './databaseUpgrade.css'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'

import DatabaseUpgradeApp from './DatabaseUpgradeApp'

const params = new URLSearchParams(location.search)
const root = document.documentElement
root.lang = params.get('language') || navigator.language
root.classList.toggle('dark', matchMedia('(prefers-color-scheme: dark)').matches)
if (navigator.userAgent.includes('Windows')) document.body.setAttribute('os', 'windows')
const fontFamily = params.get('fontFamily')
if (fontFamily?.trim()) root.style.setProperty('--app-user-font-family', JSON.stringify(fontFamily))
const primaryColor = params.get('primaryColor')
if (primaryColor && CSS.supports('color', primaryColor)) root.style.setProperty('--cs-theme-primary', primaryColor)

const panel = createRoot(document.getElementById('root')!)
const message = params.get('databaseUpgrade') ?? ''
const usedDatabaseBytes = Number(params.get('usedDatabaseBytes')) || 0
const render = (complete: boolean) =>
  panel.render(<DatabaseUpgradeApp message={message} usedDatabaseBytes={usedDatabaseBytes} complete={complete} />)
// oxlint-disable-next-line @eslint-react/dom-no-flush-sync -- The first native paint must include the status when the upgrade panel appears.
flushSync(() => render(false))
void window.databaseUpgrade?.whenComplete().then(() => render(true))
