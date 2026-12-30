import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { createPlan } from '../scripts/validation/plan.mjs'

const dir = new URL('./', import.meta.url)
const execute = (gate, event, jobs) =>
  spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/validation/verify.mjs', dir)), gate], {
    env: { ...process.env, GITHUB_EVENT_NAME: event, VALIDATION_JOBS: JSON.stringify(jobs) },
    encoding: 'utf8'
  })
function compare(event, jobs, label, expected) {
  const general = execute('general', event, jobs)
  const renderer = execute('renderer', event, jobs)
  const candidate = execute('tests', event, jobs)
  const oldPass = general.status === 0 && renderer.status === 0
  const newPass = candidate.status === 0
  assert.equal(newPass, oldPass, label)
  if (expected !== undefined) assert.equal(newPass, expected, label)
  return newPass
}
const fixtures = JSON.parse(readFileSync(new URL('./test-fixtures/test-summary-replay.json', dir), 'utf8'))
for (const { id, event, hostedPass, jobs } of fixtures) compare(event, jobs, id, hostedPass)
const planned = createPlan([], 'full fixture')
const absent = createPlan([])
const req = ['affected-test-shard', 'main-test-shard', 'package-test', 'platform-test', 'renderer-test-shard']
const scenario = (plan, status) => ({
  changes: { result: 'success', outputs: { plan: JSON.stringify(plan) } },
  ...Object.fromEntries(req.map((x) => [x, { result: status }]))
})
let faults = 0
function fault(event, fixture, id, result) {
  const jobs = { ...fixture }
  if (result === 'missing') delete jobs[id]
  else jobs[id] = { ...jobs[id], result }
  compare(event, jobs, `${event}/${id}=${result}`, false)
  faults++
}
const full = { ...scenario(planned, 'success'), 'affected-test-shard': { result: 'skipped' } }
const pr = scenario({ ...planned, projects: [], platform: false }, 'skipped')
pr['affected-test-shard'] = { result: 'success' }
const docs = scenario(absent, 'skipped')
compare('schedule', full, 'full success', true)
compare('pull_request', pr, 'affected success', true)
compare('pull_request', docs, 'docs success', true)
for (const result of ['failure', 'cancelled', 'skipped', 'missing']) {
  for (const id of ['changes', ...req.slice(1)]) fault('schedule', full, id, result)
  for (const id of ['changes', 'affected-test-shard']) fault('pull_request', pr, id, result)
}
for (const result of ['failure', 'cancelled', 'missing']) for (const id of req) fault('pull_request', docs, id, result)
fault('pull_request', docs, 'affected-test-shard', 'success')
console.log(JSON.stringify({ hostedReplays: fixtures.length, faults, positiveCases: 3 }, null, 2))
