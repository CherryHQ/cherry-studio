import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const projectRoot = path.resolve(import.meta.dirname, '../..')

function lintMessage(message: string) {
  return spawnSync('pnpm', ['exec', 'commitlint', '--verbose'], {
    cwd: projectRoot,
    encoding: 'utf8',
    input: `${message}\n`
  })
}

describe('commitlint configuration and PR title workflow', () => {
  it.each([
    'feat(chat): support branch deletion',
    'fix(gen-ui): show every zero value in an all-zero pie chart',
    'hotfix(agent-sandbox): guard home directory reads',
    'feat(plugin-sdk)!: require explicit capability grants',
    'chore(release): sync v2.3.1 metadata',
    'docs: update branching strategy'
  ])('accepts compliant header: %s', (header) => {
    const result = lintMessage(header)
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  })

  it.each([
    ['camelCase scope', 'fix(toolApproval): inspect bash herestrings'],
    ['unknown type', 'wip: quick patch'],
    ['missing subject', 'fix(chat): '],
    ['missing type separator', 'fix chat message layout']
  ])('rejects non-compliant header (%s): %s', (_label, header) => {
    const result = lintMessage(header)
    expect(result.status).not.toBe(0)
  })

  it.each([
    'Revert "fix(chat): restore messages"',
    '🤖 Daily Auto I18N (2026-12-09)',
    "Merge branch 'main' into feature/test",
    'chore: version packages (#26881)'
  ])('exempts automated or revert header: %s', (header) => {
    const result = lintMessage(header)
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  })

  it('validates PR titles safely on fork-compatible pull_request events via env stdin', () => {
    const workflow = parse(fs.readFileSync(path.join(projectRoot, '.github/workflows/pr-title-lint.yml'), 'utf8'))
    expect(workflow.on).toHaveProperty('pull_request')
    expect(workflow.on.pull_request.types).toEqual(['opened', 'edited', 'reopened', 'synchronize'])
    expect(workflow.permissions).toEqual({ contents: 'read' })

    const job = workflow.jobs['lint-pr-title']
    const checkout = job.steps[0]
    expect(checkout.with['fetch-depth']).toBe(1)
    expect(checkout.with['persist-credentials']).toBe(false)

    const lintStep = job.steps.find((step: { name?: string }) => step.name === 'Lint PR title with commitlint')
    expect(lintStep.env.PR_TITLE).toBe('${{ github.event.pull_request.title }}')
    expect(lintStep.run).not.toContain('${{')
    expect(lintStep.run).toContain('pnpm exec commitlint')
  })
})
