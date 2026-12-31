import { randomUUID } from 'node:crypto'

import {
  citeId,
  newCitePrefix as createPortableCitePrefix,
  stripCitationMarkers
} from '@cherrystudio/model-runtime/runtime'

export { citeId, stripCitationMarkers }

export function newCitePrefix(): string {
  return createPortableCitePrefix(randomUUID)
}
