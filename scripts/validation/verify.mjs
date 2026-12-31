import { verifyResults } from './plan.mjs'

const jobs = JSON.parse(process.env.VALIDATION_JOBS)
if (jobs.changes?.result !== 'success') throw new Error('Change classification did not succeed')
const plan = JSON.parse(jobs.changes.outputs.plan)
const gate = process.argv[2]
const mapping = {
  basic: { repository: 'repository-result', lint: 'lint-checks', types: 'type-checks', i18n: 'i18n-checks' },
  general: {
    renderer: 'renderer-test-shard',
    main: 'main-test-shard',
    packages: 'package-test',
    platform: 'platform-test'
  },
  renderer: { renderer: 'renderer-test-shard' }
}[gate]
if (!mapping) throw new Error('Unknown validation gate')
const steps = gate === 'basic' ? JSON.parse(process.env.VALIDATION_STEPS) : null
verifyResults(
  plan,
  Object.fromEntries(
    Object.entries(mapping).map(([group, id]) => [group, steps ? steps[id]?.outcome : jobs[id]?.result])
  ),
  Object.keys(mapping)
)
if (gate === 'general') {
  const expected =
    ((process.env.GITHUB_EVENT_NAME === 'pull_request' && plan.localTests !== true) ||
      (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && jobs.changes.outputs.test_base)) &&
    plan.tasks.includes('lint')
      ? 'success'
      : 'skipped'
  const result = jobs['affected-test-shard']?.result
  if (result !== expected) throw new Error(`affected-test-shard: expected ${expected}, received ${result ?? 'missing'}`)
}
process.stdout.write('All planned validation jobs succeeded.\n')
