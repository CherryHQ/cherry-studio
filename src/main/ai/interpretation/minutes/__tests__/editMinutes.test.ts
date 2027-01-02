import { expect, it } from 'vitest'

import type { MinutesPoint, MinutesVersion } from '@shared/ai/interpretationMinutes'

import { editMinutes } from '../editMinutes'

const point: MinutesPoint = {
  id: 'tasks-1',
  text: ['Call the printer'],
  due: 'Friday',
  sources: [{ segmentId: 'a', revision: 1 }],
  unverified: true
}
const version: MinutesVersion = {
  minutes: {
    sessionId: 'session',
    template: 'general',
    language: 'en-US',
    sections: [{ section: 'tasks', points: [point] }],
    dropped: [],
    missing: []
  },
  options: { template: 'general', language: null },
  writer: { modelName: 'Writer', serviceName: 'Service', place: 'service' },
  writtenAt: 1
}
const edited = (edit: Parameters<typeof editMinutes>[2]) =>
  editMinutes(version, 'tasks-1', edit)?.minutes.sections[0].points[0]

it('asks to check a text only until a person has written it', () => {
  expect(edited({ owner: ['Kim'] })).toMatchObject({ unverified: true, sources: point.sources })
  expect(edited({ text: ['Call them'] })).toEqual({
    id: 'tasks-1',
    text: ['Call them'],
    due: 'Friday',
    sources: point.sources
  })
})
