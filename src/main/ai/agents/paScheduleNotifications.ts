import { notifyDataApiDataChange } from '@data/dataApiDataChange'

export function notifyPaPlanCards(id?: string, kind: 'projection' | 'membership' = 'projection'): void {
  notifyDataApiDataChange([{ endpoint: '/pa/schedules', kind, ...(id && { entityIds: [id] }) }])
}
