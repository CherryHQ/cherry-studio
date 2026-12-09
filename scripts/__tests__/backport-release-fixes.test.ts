import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { expect, it } from 'vitest'
import { parse } from 'yaml'

const workflow = parse(
  readFileSync(path.resolve(import.meta.dirname, '../../.github/workflows/backport-release-fixes.yml'), 'utf8')
)

it('uses the trusted event checkout for merged fork fixes without disabling the fork guard', () => {
  expect(workflow.on).toHaveProperty('pull_request_target')
  expect(workflow.on.pull_request_target.types).toContain('milestoned')

  for (const jobName of ['prepare-backport', 'backport'] as const) {
    const job = workflow.jobs[jobName]
    const checkout = job.steps[0]
    expect(job.if, jobName).toContain("github.event.pull_request.base.ref == 'main'")
    expect(job.if, jobName).toContain('github.event.pull_request.merged == true')
    expect(checkout.uses, jobName).toBe('actions/checkout@v7')
    expect(checkout.with.ref, jobName).toBeUndefined()
    expect(checkout.with.repository, jobName).toBeUndefined()
    expect(checkout.with['allow-unsafe-pr-checkout'], jobName).not.toBe(true)
    expect(checkout.with['persist-credentials'], jobName).toBe(false)
  }
})

it.each([
  ['prepare-backport', true],
  ['prepare-backport', false],
  ['backport', true],
  ['backport', false]
] as const)('only executes %s scripts from the workflow commit (matching: %s)', (jobName, matches) => {
  const guard = workflow.jobs[jobName].steps[1]
  expect(guard.env?.WORKFLOW_SHA).toBe('${{ github.workflow_sha }}')
  const cwd = path.resolve(import.meta.dirname, '../..')
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
  const result = spawnSync('bash', ['-e', '-c', guard.run], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, WORKFLOW_SHA: matches ? sha : '0'.repeat(40) }
  })
  expect(result.status).toBe(matches ? 0 : 1)
  if (!matches) expect(result.stderr).toContain('Checked-out scripts do not match the trusted workflow commit')
})

it('separates read-only Agent preparation from write-privileged backport publishing', () => {
  const prepPermissions = workflow.jobs['prepare-backport'].permissions
  expect(prepPermissions.contents).toBe('read')
  expect(prepPermissions['pull-requests']).toBe('read')

  const publishPermissions = workflow.jobs.backport.permissions
  expect(publishPermissions.contents).toBe('write')
  expect(publishPermissions.issues).toBe('write')
  expect(publishPermissions['pull-requests']).toBe('write')
})

it('keeps classification and backport tracking tokens read-only for repository contents', () => {
  for (const name of ['classify', 'track-backport-pr']) {
    const permissions = workflow.jobs[name].permissions ?? workflow.permissions
    expect(permissions.contents, name).toBe('read')
  }
})

const targetScript = path.resolve(import.meta.dirname, '../release/backport-target.sh')

function resolveTarget(
  branches: string[],
  releases: { tag_name: string; draft: boolean }[],
  command = 'latest_backport_target',
  failReleaseRead = false
) {
  return spawnSync(
    'bash',
    [
      '-e',
      '-o',
      'pipefail',
      '-c',
      `
      gh() {
        case "$*" in
          *matching-refs*) printf '%s\\n' "$REFS" ;;
          *releases*) [ "$FAIL_RELEASE_READ" = false ] && printf '%s\\n' "$RELEASES" ;;
          *) return 1 ;;
        esac
      }
      source "$TARGET_SCRIPT"
      ${command}
      `
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        TARGET_SCRIPT: targetScript,
        REPO: 'CherryHQ/cherry-studio',
        REFS: JSON.stringify([
          branches.map((branch) => ({ ref: `refs/heads/release/${branch}`, object: { sha: branch } }))
        ]),
        RELEASES: JSON.stringify([releases]),
        FAIL_RELEASE_READ: String(failReleaseRead),
        RELEASE_BRANCH: 'release/v2.3',
        RELEASE_HEAD: 'v2.3'
      }
    }
  )
}

it.each([false, true])('targets the active minor release line regardless of draft or patch state (%s)', (hasDraft) => {
  const drafts = hasDraft ? [{ tag_name: 'v2.3.1', draft: true }] : []
  const result = resolveTarget(
    ['v2.2.7', 'v2.2', 'v2.3', 'v2.3.0-rc.1'],
    [{ tag_name: 'v2.3.0', draft: false }, ...drafts]
  )
  expect(result.status).toBe(0)
  expect(result.stdout.trim()).toBe('release/v2.3\tv2.3')
})

it('orders two-segment minor lines numerically and ignores legacy three-segment or invalid branches', () => {
  const result = resolveTarget(['v2.9', 'v2.10', 'v2.11.0', 'v99-experiment'], [])
  expect(result.status).toBe(0)
  expect(result.stdout.trim()).toBe('release/v2.10\tv2.10')
})

it('retires older minor lines once a newer minor release is published', () => {
  const result = resolveTarget(['v2.2', 'v2.3'], [{ tag_name: 'v2.4.0', draft: false }])
  expect(result.status).toBe(0)
  expect(result.stdout).toBe('')
})

it('continues targeting the active minor line after publishing patches within that minor', () => {
  const result = resolveTarget(['v2.2', 'v2.3'], [{ tag_name: 'v2.3.2', draft: false }])
  expect(result.status).toBe(0)
  expect(result.stdout.trim()).toBe('release/v2.3\tv2.3')
})

it('reports a release API failure instead of assuming the target is unpublished', () => {
  expect(resolveTarget(['v2.3'], [], 'latest_backport_target', true).status).toBe(1)
})

it('rejects a stale selection before writing a backport', () => {
  expect(resolveTarget(['v2.3'], [], 'revalidate_backport_target').status).toBe(0)
  expect(resolveTarget(['v2.3', 'v2.4'], [], 'revalidate_backport_target').status).toBe(1)
  expect(resolveTarget(['v2.3'], [], 'RELEASE_HEAD=old revalidate_backport_target').status).toBe(1)
  expect(resolveTarget(['v2.3'], [{ tag_name: 'v2.4.0', draft: false }], 'revalidate_backport_target').status).toBe(1)
})
