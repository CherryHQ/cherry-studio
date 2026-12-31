import { useCaptionLook } from '@renderer/components/interpretation/useCaptionLook'

import { CaptionPreview } from './CaptionPreview'
import { useInterpreterSetup } from './useInterpreterSetup'

export function CaptionsTopic() {
  const { look } = useCaptionLook()
  const { pair } = useInterpreterSetup()
  return <CaptionPreview look={look} pair={pair} />
}
