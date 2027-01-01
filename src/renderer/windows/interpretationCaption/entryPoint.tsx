import '@renderer/assets/styles/tailwind.css'
import { createRoot } from 'react-dom/client'

import { prepareWindow } from '@renderer/windows/prepareWindow'

import InterpretationCaptionApp from './InterpretationCaptionApp'

await prepareWindow({
  preference: [
    'app.language',
    'ui.custom_css',
    'ui.theme_mode',
    'ui.theme_user.color_primary',
    'feature.interpretation.caption.background_color',
    'feature.interpretation.caption.background_opacity',
    'feature.interpretation.caption.content',
    'feature.interpretation.caption.edge',
    'feature.interpretation.caption.font',
    'feature.interpretation.caption.font_size',
    'feature.interpretation.caption.lines',
    'feature.interpretation.caption.original_color',
    'feature.interpretation.caption.preset',
    'feature.interpretation.caption.text_opacity',
    'feature.interpretation.caption.translation_color'
  ]
})

const root = createRoot(document.getElementById('root') as HTMLElement)
root.render(<InterpretationCaptionApp />)
