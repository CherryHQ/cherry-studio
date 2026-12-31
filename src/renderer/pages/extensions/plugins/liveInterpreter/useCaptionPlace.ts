import useSWR from 'swr'

import { loggerService } from '@logger'
import { type CaptionLook, captionMetrics } from '@renderer/components/interpretation/captionStyle'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { CaptionPlace, ScreenRect } from '@shared/ai/interpretation'
import { captionBoxMaxHeight, captionBoxWidth, placeCaptionBox } from '@shared/utils/interpretationCaption'

const logger = loggerService.withContext('LiveInterpreterSettings')
const GET_PLACE = 'ai.interpretation.caption_window.get_place'

export interface PlaceChange {
  /** Null for the usual place. */
  readonly box: ScreenRect | null
  /** In percent of the display. Null for the usual width. */
  readonly width: number | null
}

/** Where captions with this look appear on the screen. */
export function useCaptionPlace(look: CaptionLook) {
  const { data: place, mutate } = useSWR(GET_PLACE, () => ipcApi.request(GET_PLACE))
  useIpcOn('ai.interpretation.caption_window.place_changed', (next) => void mutate(next, { revalidate: false }))

  const save = async ({ box, width }: PlaceChange) => {
    if (!place) return
    try {
      await mutate(ipcApi.request('ai.interpretation.caption_window.set_place', { box, width }), {
        // Without a box only the main process knows the place.
        ...(box && { optimisticData: { ...place, anchor: box, width, moved: true } }),
        revalidate: false
      })
    } catch (error) {
      logger.error('Failed to move the captions', error as Error)
    }
  }

  return { place, box: place && boxOf(place, look), save }
}

function boxOf({ anchor, width, workArea }: CaptionPlace, look: CaptionLook): ScreenRect {
  const { height, paddingY } = captionMetrics(look, captionBoxMaxHeight(workArea))
  return placeCaptionBox(anchor, { width: captionBoxWidth(workArea, width), height: height + 2 * paddingY }, workArea)
}
