import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { isPaSchedulingEnabled } from '@main/ai/agents/paScheduleAvailability'

export function notifyPaPlanCards(id?: string, kind: 'projection' | 'membership' = 'projection'): void {
  if (!isPaSchedulingEnabled()) return
  notifyDataApiDataChange([{ endpoint: '/pa/schedules', kind, ...(id && { entityIds: [id] }) }])
}
