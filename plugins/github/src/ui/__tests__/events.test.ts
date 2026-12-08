import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { WorkspaceGitHubStatus } from '../../server/rpcContract'
import {
  getSelectedGitHubPr,
  isSelectedPrDifferentFromWorkspacePr,
  resolveSelectedPrRepoScope,
  setSelectedGitHubPr,
  subscribeSelectedGitHubPr
} from '../events'

const repoBStatus: WorkspaceGitHubStatus = {
  isGitRepo: true,
  isGitHubRepo: true,
  host: 'github.com',
  owner: 'orgB',
  repo: 'repoB',
  branch: 'feat/b',
  defaultBranch: 'main',
  isDefaultBranch: false,
  hasUpstream: true,
  ahead: 0,
  behind: 0,
  dirtyCount: 0,
  workingTreeClean: true,
  hasConflicts: false,
  ghInstalled: true,
  ghAuthenticated: true,
  pr: {
    number: 42,
    title: 'Repo B PR #42',
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/orgB/repoB/pull/42',
    headRefName: 'feat/b',
    baseRefName: 'main',
    reviewDecision: null,
    checksTotal: 0,
    checksPassed: 0,
    checksFailed: 0,
    checksPending: 0
  }
}

describe('selected GitHub PR store', () => {
  beforeEach(() => {
    setSelectedGitHubPr(null)
  })

  it('stores repo-scoped selection keyed by workspace path so the right panel reads it on mount', () => {
    setSelectedGitHubPr({ workspacePath: '/workspace-a', owner: 'orgA', repo: 'repoA', number: 123 })

    expect(getSelectedGitHubPr('/workspace-a')).toEqual({
      workspacePath: '/workspace-a',
      owner: 'orgA',
      repo: 'repoA',
      number: 123
    })
    expect(getSelectedGitHubPr('/workspace-b')).toBeNull()
    expect(getSelectedGitHubPr(undefined)).toBeNull()
  })

  it('supports unbound-workspace sessions without colliding with workspace-bound sessions', () => {
    const unboundListener = vi.fn()
    const boundListener = vi.fn()
    const unsubUnbound = subscribeSelectedGitHubPr(undefined, unboundListener)
    const unsubBound = subscribeSelectedGitHubPr('/workspace-a', boundListener)

    setSelectedGitHubPr({ owner: 'orgA', repo: 'repoA', number: 77 })
    expect(getSelectedGitHubPr(undefined)).toEqual({ owner: 'orgA', repo: 'repoA', number: 77 })
    expect(unboundListener).toHaveBeenLastCalledWith({ owner: 'orgA', repo: 'repoA', number: 77 })
    expect(boundListener).toHaveBeenLastCalledWith(null)

    unsubUnbound()
    unsubBound()
  })

  it('notifies workspace subscribers on change and stops after unsubscribe', () => {
    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const unsubA = subscribeSelectedGitHubPr('/workspace-a', listenerA)
    const unsubB = subscribeSelectedGitHubPr('/workspace-b', listenerB)

    setSelectedGitHubPr({ workspacePath: '/workspace-a', owner: 'orgA', repo: 'repoA', number: 42 })
    expect(listenerA).toHaveBeenLastCalledWith({
      workspacePath: '/workspace-a',
      owner: 'orgA',
      repo: 'repoA',
      number: 42
    })
    expect(listenerB).toHaveBeenLastCalledWith(null)

    setSelectedGitHubPr(null)
    expect(listenerA).toHaveBeenLastCalledWith(null)

    unsubA()
    unsubB()
    setSelectedGitHubPr({ workspacePath: '/workspace-a', owner: 'orgA', repo: 'repoA', number: 99 })
    expect(listenerA).toHaveBeenCalledTimes(2)
  })

  it('resolves repo-scoped Overview PR selection over workspace repo even when PR numbers collide', () => {
    const selectedFromRepoA = { workspacePath: '/workspace-b', owner: 'orgA', repo: 'repoA', number: 42 }
    expect(resolveSelectedPrRepoScope(selectedFromRepoA, repoBStatus)).toEqual({
      mode: 'repo',
      owner: 'orgA',
      repo: 'repoA',
      number: 42
    })
    expect(isSelectedPrDifferentFromWorkspacePr(selectedFromRepoA, repoBStatus)).toBe(true)

    const selectedFromRepoB = { workspacePath: '/workspace-b', owner: 'orgB', repo: 'repoB', number: 42 }
    expect(isSelectedPrDifferentFromWorkspacePr(selectedFromRepoB, repoBStatus)).toBe(false)
    expect(resolveSelectedPrRepoScope(null, repoBStatus)).toEqual({ mode: 'workspace', number: 42 })
  })
})
