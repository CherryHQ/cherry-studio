import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { evaluateBackportGuardrails, inspectGitRange } from '../release/check-backport-guardrails'
import {
  milestoneMatchesLine,
  parseReleaseLineBranch,
  releaseBranchForTag,
  resolvePreparationRoute,
  resolveReleaseLineState,
  selectActiveReleaseLine
} from '../release/release-line'
import { syncPostReleaseMetadata } from '../release/sync-post-release-metadata'
import { renderBackportPrBody, validateBackportAudit } from '../release/validate-backport-audit'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('release-line routing and dual state', () => {
  it('parses 2-segment minor branches and rejects legacy 3-segment branches', () => {
    expect(parseReleaseLineBranch('release/v2.3')).toEqual({
      branch: 'release/v2.3',
      line: 'v2.3',
      major: 2,
      minor: 3
    })
    expect(parseReleaseLineBranch('release/v2.3.1')).toBeNull()
    expect(releaseBranchForTag('v2.10.3-rc.1')).toBe('release/v2.10')
    expect(milestoneMatchesLine('v2.3.1', 'v2.3')).toBe(true)
    expect(milestoneMatchesLine('v2.3.0-rc.2', 'v2.3')).toBe(true)
    expect(milestoneMatchesLine('v2.4.0', 'v2.3')).toBe(false)
  })

  it('selects the highest active minor branch and computes Accumulating vs Releasing states', () => {
    const active = selectActiveReleaseLine({
      branches: [
        { branch: 'release/v2.2.7', head: 'sha-legacy' },
        { branch: 'release/v2.2', head: 'sha-22' },
        { branch: 'release/v2.3', head: 'sha-23' }
      ],
      publishedTags: ['v2.3.0', 'v2.3.1']
    })
    expect(active).toMatchObject({ branch: 'release/v2.3', head: 'sha-23', line: 'v2.3' })
    expect(resolveReleaseLineState({ packageVersion: '2.3.1', publishedTags: ['v2.3.0', 'v2.3.1'] })).toBe(
      'accumulating'
    )
    expect(resolveReleaseLineState({ packageVersion: '2.3.2', publishedTags: ['v2.3.0', 'v2.3.1'] })).toBe('releasing')
  })

  it('routes patch on active Accumulating line to advance-line and minor/major to cut-minor', () => {
    const publishedReleases = [
      { tag_name: 'v2.2.7', draft: false, published_at: '2026-12-01T00:00:00Z' },
      { tag_name: 'v2.3.0-rc.1', draft: false, published_at: '2026-12-03T00:00:00Z' }
    ]
    const activeLine = { branch: 'release/v2.3', head: 'sha-23', line: 'v2.3', major: 2, minor: 3 }

    const graduate = resolvePreparationRoute({
      requestedVersion: '2.3.0',
      currentMainVersion: '2.2.7',
      activeLine,
      activeLinePackageVersion: '2.3.0-rc.1',
      publishedReleases
    })
    expect(graduate).toMatchObject({
      route: 'advance-line',
      targetVersion: '2.3.0',
      targetBranch: 'release/v2.3',
      baselineTag: 'v2.2.7',
      sourceBranch: 'release/v2.3'
    })

    const nextMinor = resolvePreparationRoute({
      requestedVersion: 'minor',
      currentMainVersion: '2.3.0-rc.1',
      activeLine,
      activeLinePackageVersion: '2.3.0-rc.1',
      publishedReleases
    })
    expect(nextMinor).toMatchObject({
      route: 'cut-minor',
      targetVersion: '2.4.0',
      targetBranch: 'release/v2.4',
      sourceBranch: 'main'
    })

    expect(() =>
      resolvePreparationRoute({
        requestedVersion: 'patch',
        currentMainVersion: '2.3.0',
        activeLine,
        activeLinePackageVersion: '2.3.1',
        publishedReleases
      })
    ).toThrow('still releasing v2.3.1')
  })
})

describe('structured post-release metadata sync', () => {
  it('syncs consecutive patches onto main without 3-way conflicts', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'post-release-sync-'))
    roots.push(root)
    const pkgPath = path.join(root, 'package.json')
    const builderPath = path.join(root, 'electron-builder.yml')
    const historyPath = path.join(root, 'release-history.json')

    fs.writeFileSync(pkgPath, JSON.stringify({ name: 'CherryStudio', version: '2.3.0' }, null, 2) + '\n')
    fs.writeFileSync(
      builderPath,
      'appId: com.cherry\nreleaseInfo:\n  releaseNotes: |\n    <!--LANG:en-->\n    Old\n    <!--LANG:zh-CN-->\n    旧\n    <!--LANG:END-->\n'
    )
    fs.writeFileSync(historyPath, JSON.stringify([{ version: '2.3.0', releaseNotes: 'old' }], null, 2) + '\n')

    const publishedBuilder =
      'appId: com.cherry\nreleaseInfo:\n  releaseNotes: |\n    <!--LANG:en-->\n    Cherry Studio 2.3.1\n    <!--LANG:zh-CN-->\n    Cherry Studio 2.3.1 中文\n    <!--LANG:END-->\n'

    const result = syncPostReleaseMetadata({
      mainPackagePath: pkgPath,
      mainBuilderPath: builderPath,
      mainHistoryPath: historyPath,
      publishedVersion: '2.3.1',
      publishedBuilderContent: publishedBuilder,
      isLatestPublished: true
    })

    expect(result).toEqual({
      changedFiles: [pkgPath, builderPath, historyPath],
      versionUpdated: true,
      notesUpdated: true,
      historyUpdated: true
    })
    expect(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version).toBe('2.3.1')
    expect(fs.readFileSync(builderPath, 'utf8')).toContain('Cherry Studio 2.3.1 中文')
    const history = JSON.parse(fs.readFileSync(historyPath, 'utf8'))
    expect(history.map((entry: { version: string }) => entry.version)).toEqual(['2.3.1', '2.3.0'])
  })

  it('does not downgrade main version or releaseNotes when syncing an older maintenance patch', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'post-release-older-'))
    roots.push(root)
    const pkgPath = path.join(root, 'package.json')
    const builderPath = path.join(root, 'electron-builder.yml')
    const historyPath = path.join(root, 'release-history.json')

    fs.writeFileSync(pkgPath, JSON.stringify({ version: '2.4.0' }, null, 2) + '\n')
    fs.writeFileSync(
      builderPath,
      'releaseInfo:\n  releaseNotes: |\n    <!--LANG:en-->\n    2.4.0\n    <!--LANG:zh-CN-->\n    2.4.0 中文\n    <!--LANG:END-->\n'
    )
    fs.writeFileSync(historyPath, JSON.stringify([{ version: '2.4.0', releaseNotes: 'n' }], null, 2) + '\n')

    const result = syncPostReleaseMetadata({
      mainPackagePath: pkgPath,
      mainBuilderPath: builderPath,
      mainHistoryPath: historyPath,
      publishedVersion: '2.3.2',
      publishedBuilderContent:
        'releaseInfo:\n  releaseNotes: |\n    <!--LANG:en-->\n    2.3.2\n    <!--LANG:zh-CN-->\n    2.3.2 中文\n    <!--LANG:END-->\n',
      isLatestPublished: false
    })

    expect(result).toEqual({
      changedFiles: [historyPath],
      versionUpdated: false,
      notesUpdated: false,
      historyUpdated: true
    })
    expect(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version).toBe('2.4.0')
    const history = JSON.parse(fs.readFileSync(historyPath, 'utf8'))
    expect(history.map((entry: { version: string }) => entry.version)).toEqual(['2.4.0', '2.3.2'])
  })
})

describe('deterministic release guardrails', () => {
  it('blocks merge commits, DB migrations, control-plane files, and accumulating-state metadata edits', () => {
    const blocked = evaluateBackportGuardrails({
      changedFiles: [
        'migrations/sqlite-drizzle/0099_test.sql',
        'package.json',
        'electron-builder.yml',
        '.github/workflows/ci.yml'
      ],
      mergeCommits: ['deadbeef'],
      releaseState: 'accumulating',
      sourceFiles: ['src/main/fix.ts']
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.errors).toHaveLength(5)
    expect(blocked.extraFiles).toEqual([
      'migrations/sqlite-drizzle/0099_test.sql',
      'package.json',
      'electron-builder.yml',
      '.github/workflows/ci.yml'
    ])
  })

  it('allows release-note updates during Releasing state and honors explicit overrides', () => {
    const allowed = evaluateBackportGuardrails({
      changedFiles: ['src/main/fix.ts', 'electron-builder.yml', 'resources/cherry-studio/release-history.json'],
      mergeCommits: [],
      releaseState: 'releasing',
      sourceFiles: ['src/main/fix.ts']
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.extraFiles).toEqual([])

    const overriddenMigration = evaluateBackportGuardrails({
      changedFiles: ['migrations/sqlite-drizzle/0099_test.sql'],
      mergeCommits: [],
      releaseState: 'accumulating',
      overrideLabels: ['backport-migration-override']
    })
    expect(overriddenMigration.ok).toBe(true)
  })

  it('inspects git range cleanly without false positives on regular commits', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guardrail-git-'))
    roots.push(root)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
    git('init', '-b', 'release/v2.3')
    git('config', 'user.name', 'Test')
    git('config', 'user.email', 'test@example.com')
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1\n')
    git('add', '.')
    git('commit', '-m', 'base')
    const base = git('rev-parse', 'HEAD')
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 2\n')
    git('add', '.')
    git('commit', '-m', 'fix(core): update a')
    const head = git('rev-parse', 'HEAD')

    expect(inspectGitRange({ cwd: root, baseSha: base, headSha: head })).toEqual({
      changedFiles: ['a.ts'],
      mergeCommits: []
    })
  })
})

describe('Agent backport audit validation', () => {
  it('blocks unapproved BLOCK verdicts and requires Draft mode for WARN or conflict-adapted patches', () => {
    const blockResult = {
      verdict: 'BLOCK',
      statedScope: 'Fix pie chart zero state',
      patchMode: 'clean',
      verified: true,
      outOfScopeItems: [
        {
          file: 'src/unrelated.ts',
          lines: '10-25',
          category: 'drive-by-refactor',
          evidence: 'Renamed unrelated helper',
          whyUnexplained: 'PR only describes pie chart fix'
        }
      ],
      deviationsFromSource: [],
      prTitle: 'fix(gen-ui): pie chart zero state',
      prSummary: 'Fixes zero state',
      verificationSummary: 'git apply clean'
    }

    expect(validateBackportAudit(blockResult)).toMatchObject({ action: 'block', openAsDraft: false })
    expect(validateBackportAudit(blockResult, { scopeApproved: true })).toMatchObject({
      action: 'open',
      openAsDraft: true,
      effectiveVerdict: 'WARN'
    })

    const adapted = validateBackportAudit({
      ...blockResult,
      verdict: 'PASS',
      patchMode: 'conflict-adapted',
      outOfScopeItems: [],
      deviationsFromSource: [{ file: 'src/a.ts', summary: 'Adapted import path for v2.3' }]
    })
    expect(adapted).toEqual({ action: 'open', openAsDraft: true, effectiveVerdict: 'PASS' })

    const body = renderBackportPrBody({
      audit: {
        ...blockResult,
        verdict: 'PASS',
        patchMode: 'conflict-adapted',
        outOfScopeItems: [],
        deviationsFromSource: [{ file: 'src/a.ts', summary: 'Adapted import path for v2.3' }]
      },
      commitUrl: 'https://github.com/CherryHQ/cherry-studio/commit/abc',
      releaseBranch: 'release/v2.3',
      releaseState: 'accumulating',
      sourcePrNumber: '123',
      sourceUrl: 'https://github.com/CherryHQ/cherry-studio/pull/123',
      targetLabel: '2.3.1'
    })
    expect(body).toContain('<!-- release-backport-source-pr: 123 -->')
    expect(body).toContain('Adapted import path for v2.3')
  })
})

describe('updated release workflow contracts', () => {
  const workflowRoot = path.resolve(import.meta.dirname, '../../.github/workflows')

  it('skips Auto Release Build in Accumulating state and passes branch + tag in Releasing state', () => {
    const autoBuild = parse(fs.readFileSync(path.join(workflowRoot, 'auto-release-build.yml'), 'utf8'))
    const script = autoBuild.jobs.dispatch.steps[0].run
    expect(script).toContain('Accumulating state, skipping build dispatch')
    expect(script).toContain('-f branch="$BRANCH"')
    expect(script).toContain('-f tag="$TAG"')
  })

  it('enforces release-guardrails in CI for PRs targeting release/v* without flagging GitHub PR merge commit', () => {
    const ci = parse(fs.readFileSync(path.join(workflowRoot, 'ci.yml'), 'utf8'))
    const guardrails = ci.jobs['release-guardrails']
    expect(guardrails.if).toContain("startsWith(github.event.pull_request.base.ref, 'release/v')")
    const step = guardrails.steps.find((s: { name?: string }) => s.name === 'Evaluate deterministic release guardrails')
    expect(step.run).toContain('--head "$HEAD_SHA"')
  })

  it('closes matching milestone and uses structured metadata sync in post-release', () => {
    const postRelease = parse(fs.readFileSync(path.join(workflowRoot, 'post-release.yml'), 'utf8'))
    const job = postRelease.jobs['sync-release-metadata']
    const prepStep = job.steps.find((s: { id?: string }) => s.id === 'metadata')
    expect(prepStep.run).toContain('sync-post-release-metadata.js')
    const closeStep = job.steps.find((s: { name?: string }) => s.name === 'Close published release milestone')
    expect(closeStep).toBeDefined()
    expect(closeStep.run).toContain('milestones')
  })
})
