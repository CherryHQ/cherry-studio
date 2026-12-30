import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

const jobs = JSON.parse(process.env.VALIDATION_JOBS)
assert.equal(jobs.changes.result, 'success')
assert.equal(jobs['affected-test-shard'].result, 'failure')
for (const name of ['main-test-shard', 'package-test', 'platform-test', 'renderer-test-shard']) {
  assert.equal(jobs[name].result, 'skipped', name)
}

const verify = (mode) =>
  spawnSync(process.execPath, ['scripts/validation/verify.mjs', mode], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request' }
  })
const combined = verify('tests')
const general = verify('general')
const renderer = verify('renderer')
assert.equal(renderer.status, 0, renderer.stderr)
for (const result of [combined, general]) {
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /affected-test-shard: expected success, received failure/)
}
console.log('Actual GitHub needs: failed matrix and four skipped jobs; combined gate rejected the failed matrix.')
