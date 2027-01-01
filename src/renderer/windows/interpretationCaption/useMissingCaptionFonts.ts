import { useEffect, useMemo, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { InterpretationCaptionFont } from '@shared/data/preference/preferenceTypes'

import { missingFonts } from './captionStyle'

const logger = loggerService.withContext('InterpretationCaption')

/** The caption fonts that this computer does not have. Empty until that is known, or if it cannot be found out. */
export function useMissingCaptionFonts(): ReadonlySet<InterpretationCaptionFont> {
  const [installed, setInstalled] = useState<readonly string[]>([])
  useEffect(() => {
    ipcApi
      .request('system.get_fonts')
      .then(setInstalled)
      .catch((error: unknown) => logger.error('Failed to list the installed fonts', error as Error))
  }, [])
  return useMemo(() => missingFonts(installed), [installed])
}
