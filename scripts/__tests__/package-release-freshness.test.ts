import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const workflow = parse(
  readFileSync(path.resolve(import.meta.dirname, '../../.github/workflows/release-packages.yml'), 'utf8')
)
const steps = workflow.jobs.release.steps

describe('package release freshness', () => {
  it('checks out live main under serialized concurrency without cancelling npm publication', () => {
    const checkoutStep = steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/checkout@'))
    expect(checkoutStep?.with).toMatchObject({
      ref: 'main',
      'fetch-depth': 0
    })
    expect(workflow.concurrency).toEqual({
      group: '${{ github.workflow }}-${{ github.ref }}',
      'cancel-in-progress': false
    })
  })

  it('gates changesets and UI alpha publication without an obsolete release-head skip guard', () => {
    expect(steps.find((step: { id?: string }) => step.id === 'release-head')).toBeUndefined()

    const changesets = steps.find((step: { id?: string }) => step.id === 'changesets')
    expect(changesets?.if).toBe('${{ !inputs.ui_version }}')

    const ui = steps.find((step: { name?: string }) => step.name === 'Publish checked UI alpha')
    expect(ui?.if).toBe("github.event_name == 'workflow_dispatch' && inputs.ui_version != ''")
  })
})
