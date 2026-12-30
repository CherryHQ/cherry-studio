import { execFileSync, spawnSync } from 'node:child_process'

const repository = process.env.GITHUB_REPOSITORY
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 20_000 }).trim()
const api = (path) =>
  JSON.parse(execFileSync('gh', ['api', `repos/${repository}/actions/${path}`], { encoding: 'utf8', timeout: 10_000 }))

function selectBase() {
  const head = git('rev-parse', 'HEAD')
  const [run] = api('workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1').workflow_runs
  if (
    run?.event !== 'push' ||
    run.head_branch !== 'main' ||
    run.conclusion !== 'success' ||
    run.head_repository?.full_name !== repository ||
    !/^[a-f0-9]{40}$/.test(run.head_sha) ||
    run.head_sha === head
  ) {
    return
  }

  const { jobs } = api(`runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`)
  const succeeded = new Map(jobs.filter((job) => job.conclusion === 'success').map((job) => [job.name, job]))
  // A successful run under the previous policy may have missed earlier pushes.
  const marked = succeeded
    .get('changes')
    ?.steps?.some((step) => step.name === 'Main cumulative static validation v1' && step.conclusion === 'success')
  if (!marked || !['basic-checks', 'general-test', 'render-test'].every((name) => succeeded.has(name))) return

  const isAncestor = () =>
    spawnSync('git', ['merge-base', '--is-ancestor', run.head_sha, head], { stdio: 'ignore' }).status === 0
  if (!isAncestor()) {
    if (git('rev-parse', '--is-shallow-repository') !== 'true') return
    git('fetch', '--no-tags', '--deepen=50', 'origin', head)
    if (!isAncestor()) return
  }
  return run.head_sha
}

try {
  const base = selectBase()
  if (base) process.stdout.write(`${base}\n`)
  else console.error('No verified main CI baseline. Running full static validation.')
} catch (error) {
  console.error('Could not resolve the main CI baseline. Running full static validation.', error.message)
}
