import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

import type { JSONReport, JSONReportSuite } from '@playwright/test/reporter'
import { parse } from 'yaml'

import {
  caseGrep,
  getCase,
  missingCapabilities,
  parseTaskSelection,
  PHASE_IDS,
  resolveWorkflowTasks,
  selectCases,
  supportsPlatform,
  TASK_IDS,
  TASK_SELECTIONS
} from '../cases'

describe('regression execution plan', () => {
  it('prepares the isolated runtime before native fixtures can start any Electron instance', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
    const steps = workflow.jobs.test.steps as Array<{ run?: string }>
    const sign = steps.findIndex((step) => step.run?.includes('cli.ts prepare-mac-runtime'))
    const native = steps.findIndex((step) => step.run?.includes('nativeAdapters.test.ts'))
    const launch = steps.findIndex((step) => step.run?.includes('cli.ts launch'))
    expect(sign).toBeGreaterThan(-1)
    expect(native).toBeGreaterThan(sign)
    expect(launch).toBeGreaterThan(native)
  })

  it.each(['branch', 'tag'])(
    'signs macOS fixture runtime from the correct dependency tree for %s without replacing release installation',
    (mode) => {
      const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
      const sign = workflow.jobs.test.steps.find((step: { run?: string }) =>
        step.run?.includes('cli.ts prepare-mac-runtime')
      )
      for (const platform of ['macos', 'windows']) {
        const context = {
          needs: { resolve: { outputs: { mode } } },
          matrix: { platform },
          env: { TARGET_DIR: '/owned/application' },
          github: { workspace: '/owned/controller' }
        }
        expect(runInNewContext(sign.if, context)).toBe(platform === 'macos')
        const source = sign.env.MAC_RUNTIME_TARGET_DIR.replace(/^\$\{\{\s*|\s*\}\}$/g, '')
        expect(runInNewContext(source, context)).toBe(mode === 'branch' ? '/owned/application' : '/owned/controller')
      }
      expect(sign.run).toContain('--target-root "$MAC_RUNTIME_TARGET_DIR"')
      const release = workflow.jobs.test.steps.find((step: { run?: string }) => step.run?.includes('cli.ts release'))
      expect(runInNewContext(release.if, { needs: { resolve: { outputs: { mode } } } })).toBe(mode === 'tag')
    }
  )

  it('accepts comma-separated tasks while preserving full regression as the default', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
    const { suite, task } = workflow.on.workflow_dispatch.inputs
    expect(suite).toMatchObject({ type: 'choice', default: 'all', options: ['all', 'regression', 'smoke'] })
    expect(task.type).toBe('string')
    expect(task.default).toBe('all')
  })

  it('caches only tool downloads and still installs and checks every tool on a cache hit', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
    const steps = workflow.jobs.test.steps
    const cacheIndex = steps.findIndex((step: { name: string }) => step.name === 'Cache code tool downloads')
    const installIndex = steps.findIndex((step: { name: string }) => step.name === 'Install code tools under test')
    const cache = steps[cacheIndex]
    const install = steps[installIndex]
    expect(cacheIndex).toBeGreaterThan(-1)
    expect(cacheIndex).toBeLessThan(installIndex)
    expect(cache.with.path).toBe(`${install.env.npm_config_cache}/_cacache`)
    expect(install.env.npm_config_cache).toBe('${{ runner.temp }}/cherry-code-tools-npm')
    for (const dimension of ['runner.os', 'runner.arch', 'env.NODE_VERSION']) {
      expect(cache.with.key).toContain(`\${{ ${dimension} }}`)
    }
    expect(cache.with.key).toContain("hashFiles('.github/workflows/e2e-regression-test.yml')")
    expect(install.if).toBeUndefined()
    expect(install.run).toMatch(/^npm install --global /)
    for (const tool of ['@anthropic-ai/claude-code', '@openai/codex', 'openclaw']) {
      expect(install.run).toMatch(new RegExp(`${tool}@\\d+\\.\\d+\\.\\d+(?:\\s|$)`))
    }
    for (const command of ['claude --version', 'codex --version', 'openclaw --version']) {
      expect(install.run.split('\n')).toContain(command)
    }
  })

  it('prepares the Windows registry PATH before launches that exercise OpenClaw', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
    const steps = workflow.jobs.test.steps as Array<{ name: string; if?: string }>
    const install = steps.findIndex(({ name }) => name === 'Install code tools under test')
    const verify = steps.findIndex(({ name }) => name === 'Verify OpenClaw on the Windows system PATH')
    const launch = steps.findIndex(({ name }) => name === 'Launch controlled Cherry Studio once')
    expect(verify).toBeGreaterThan(install)
    expect(verify).toBeLessThan(launch)
    for (const platform of ['windows', 'macos']) {
      for (const task of ['all', 'code-tools', 'openclaw', 'settings,openclaw', 'chat-core', 'code-cli']) {
        const context = {
          matrix: { platform },
          needs: { resolve: { outputs: { task } } },
          contains: (value: string, part: string) => value.includes(part),
          format: (template: string, value: string) => template.replace('{0}', value)
        }
        const includesOpenClaw = selectCases(parseTaskSelection(task)).some(({ id }) => id === 'CODE-03')
        expect(runInNewContext(steps[verify].if!, context)).toBe(platform === 'windows' && includesOpenClaw)
      }
    }
  })

  it.each([
    { event_name: 'schedule', ref_type: 'branch', ref: 'refs/heads/main', allowed: true },
    { event_name: 'workflow_dispatch', ref_type: 'branch', ref: 'refs/heads/main', allowed: true },
    { event_name: 'workflow_dispatch', ref_type: 'branch', ref: 'refs/heads/feature/e2e-fix', allowed: true },
    { event_name: 'workflow_dispatch', ref_type: 'tag', ref: 'refs/tags/v2.0.8', allowed: false },
    { event_name: 'pull_request', ref_type: 'branch', ref: 'refs/pull/123/merge', allowed: false },
    { event_name: 'push', ref_type: 'branch', ref: 'refs/heads/main', allowed: false }
  ])('gates controller execution for $event_name on $ref', ({ allowed, ...github }) => {
    const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
    expect(Object.keys(workflow.on).sort()).toEqual(['schedule', 'workflow_dispatch'])
    expect(runInNewContext(workflow.jobs.resolve.if, { github })).toBe(allowed)
    expect(workflow.concurrency['cancel-in-progress']).toBe(false)
  })

  it('builds each platform once and restores that artifact before either suite can launch', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
    const { build, test, smoke } = workflow.jobs
    expect(build.strategy.matrix.include.map(({ platform }: { platform: string }) => platform)).toEqual([
      'macos',
      'windows'
    ])
    const buildSteps = build.steps as Array<{ name: string; run?: string; with?: { name?: string } }>
    const commands = buildSteps.flatMap(({ run }) => run?.split('\n') ?? [])
    expect(commands.filter((command) => command.includes('electron-vite build'))).toHaveLength(1)
    expect(commands).toContain('pnpm run build:utility-process')
    const upload = buildSteps.find(({ name }) => name === 'Upload platform build')

    for (const [suite, launch] of [
      [test, 'Launch controlled Cherry Studio once'],
      [smoke, 'Run standalone smoke suite']
    ] as const) {
      expect(suite.needs).toEqual(['resolve', 'build'])
      expect(suite.strategy.matrix).toEqual(build.strategy.matrix)
      const steps = suite.steps as Array<{ name: string; run?: string; with?: { name?: string } }>
      const download = steps.find(({ name }) => name === 'Download platform build')
      expect(download?.with?.name).toBe(upload?.with?.name)
      const find = (name: string) => steps.findIndex((step) => step.name === name)
      const restore = find('Verify and restore platform build')
      const rebuild = find('Rebuild the application native module')
      expect(restore).toBeGreaterThan(find('Download platform build'))
      expect(rebuild).toBeGreaterThan(restore)
      expect(find(launch)).toBeGreaterThan(rebuild)
      expect(steps.some(({ run }) => run?.includes('electron-vite build'))).toBe(false)
    }
  })

  it.each([
    ['branch', 'all', 'success', true, true],
    ['branch', 'regression', 'success', true, false],
    ['branch', 'smoke', 'success', false, true],
    ['branch', 'all', 'failure', false, false],
    ['tag', 'all', 'skipped', true, false]
  ] as const)('schedules %s %s after build %s', (mode, suite, build, regression, smoke) => {
    const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
    const context = {
      cancelled: () => false,
      needs: {
        resolve: { result: 'success', outputs: { mode, ...resolveWorkflowTasks({ suite }, mode) } },
        build: { result: build }
      }
    }
    expect(runInNewContext(workflow.jobs.test.if, context)).toBe(regression)
    expect(runInNewContext(workflow.jobs.smoke.if, context)).toBe(smoke)
  })

  it('selects only the requested task within its workflow phase', () => {
    expect(selectCases('translation-settings', 'translation').map(({ id }) => id)).toEqual(['MP-86'])
    expect(selectCases('knowledge-smoke', 'knowledge').map(({ id }) => id)).toEqual(['K-01'])
    expect(selectCases('code-cli', 'codeTools').map(({ id }) => id)).toEqual(['CODE-01'])
    expect(selectCases('notes', 'modelsAndAssistants')).toEqual([])
    expect(selectCases('notes', 'basicFeatures').map(({ id }) => id)).toEqual(['N-01'])
    expect(() => getCase('missing')).toThrow('Unknown regression case')
  })

  it.each([
    ['notes', ['N-01', 'MP-11', 'MP-74', 'MP-75', 'MP-76', 'MP-77', 'MP-78', 'MP-79', 'MP-195', 'MP-236']],
    [
      'knowledge',
      ['K-01', 'MP-59', 'MP-60', 'MP-61', 'MP-62', 'MP-63', 'MP-64', 'MP-65', 'MP-66', 'MP-67', 'MP-176', 'MP-178']
    ],
    ['code-tools', ['CODE-01', 'CODE-03']],
    ['paintings', ['MP-91']],
    ['translation', ['T-01', 'T-02', 'MP-81', 'MP-82', 'MP-83', 'MP-85', 'MP-86']]
  ] as const)('includes existing scenarios as well as case-library scenarios in %s', (task, ids) => {
    expect(selectCases(task).map(({ id }) => id)).toEqual(ids)
  })

  it.each([
    ['notes-smoke', ['N-01']],
    ['notes-export', ['MP-11']],
    ['customize-shortcuts', ['MP-109']],
    ['knowledge-smoke', ['K-01']],
    ['mini-app-pinning', ['MP-103']],
    ['marketplace-smoke', ['MARKET-01']],
    ['scheduled-tasks', ['MP-58', 'MP-145', 'MP-189', 'MP-198', 'MP-201', 'MP-204', 'MP-242']],
    ['chat-error-recovery', ['MP-17']],
    ['chat-web-tools', ['MP-10', 'MP-35']],
    ['message-token-details', ['MP-39']],
    ['code-block-toolbar', ['MP-40']],
    ['note-knowledge-export', ['MP-79']],
    ['message-input-settings', ['MP-107']],
    ['file-library-upload', ['MP-68']],
    ['file-library-preview', ['MP-70']],
    ['native-recovery', ['MP-110', 'MP-116']],
    ['native-notifications', ['MP-110']],
    ['cherryin-chat', ['M-01']]
  ] as const)('keeps the focused task %s limited to its intended scenarios', (task, ids) => {
    expect(selectCases(task).map(({ id }) => id)).toEqual(ids)
  })

  it('rejects the removed image-generation task before execution', () => {
    expect(() => parseTaskSelection('image-generation')).toThrow()
  })

  it('keeps execution order out of selectable task names', () => {
    for (const task of TASK_SELECTIONS) expect(task).not.toMatch(/^\d/)
  })

  it('keeps task identifiers in kebab-case so module selections stay addressable', () => {
    for (const task of TASK_IDS) expect(task).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  })

  it('registers the daily regression batch under its established module tasks', () => {
    expect(selectCases('chat-core').map(({ id }) => id)).toEqual(expect.arrayContaining(['MP-228', 'MP-231']))
    expect(selectCases('mcp-skills').map(({ id }) => id)).toEqual(expect.arrayContaining(['MP-230']))
  })

  it('prepares the MCP server package for both the module and focused MCP tasks', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
    const step = workflow.jobs.test.steps.find(
      (step: { name: string }) => step.name === 'Prepare Everything MCP package'
    )
    for (const task of ['all', 'mcp-skills', 'everything-mcp', 'notes', 'notes,mcp-skills']) {
      const outputs = resolveWorkflowTasks({ task })
      expect(runInNewContext(step.if, { needs: { resolve: { outputs } } })).toBe(task !== 'notes')
    }
  })

  it('keeps each manifest phase executable by the workflow', () => {
    const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
    const phases = workflow.jobs.test.steps
      .filter((step: { run?: string }) => step.run?.includes('cli.ts run-phase'))
      .map((step: { run: string }) => /--phase ([\w-]+)/.exec(step.run)?.[1])
    expect(phases).toEqual(PHASE_IDS)
    expect(readdirSync(resolve('tests/e2e/regression/phases')).sort()).toEqual(
      PHASE_IDS.map((phase) => `${phase}.test.ts`).sort()
    )
    for (const phase of PHASE_IDS) expect(phase).toMatch(/^[a-z][a-zA-Z0-9]*$/)
  })

  it('blocks native interactions when desktop automation is missing without blocking pure UI tasks', () => {
    expect(missingCapabilities('C-02', { desktopAutomation: { available: false } })).toEqual(['desktopAutomation'])
    expect(missingCapabilities('C-02', {})).toEqual(['desktopAutomation'])
    expect(missingCapabilities('C-02', { desktopAutomation: { available: true } })).toEqual([])
    expect(missingCapabilities('N-01', {})).toEqual([])
    expect(
      missingCapabilities('MP-09', {
        desktopAutomation: { available: true },
        screenCapture: { available: false }
      })
    ).toEqual(['screenCapture'])
  })

  it('covers every regression case on both desktop platforms', () => {
    for (const { id } of selectCases('all')) {
      expect(supportsPlatform(id, 'macos'), id).toBe(true)
      expect(supportsPlatform(id, 'windows'), id).toBe(true)
    }
  })
})

it.each([
  'all',
  'notes',
  'notes-smoke',
  'knowledge',
  'code-tools',
  'native-recovery',
  'custom-provider-chat,polish-prompts,browser-recovery',
  'notes-smoke,startup-smoke,notes-smoke'
] as const)('discovers the selected %s cases through Playwright without matching another task prefix', (task) => {
  const directory = mkdtempSync(join(tmpdir(), 'cherry-regression-enumeration-'))
  try {
    const cli = createRequire(import.meta.url).resolve('@playwright/test/cli')
    const args = [cli, 'test', '--config', 'playwright.regression.config.ts', '--list', '--reporter=json']
    const selection = parseTaskSelection(task)
    const grep = caseGrep(selection)
    if (grep) args.push('--grep', grep)
    const report = JSON.parse(
      execFileSync(process.execPath, args, {
        encoding: 'utf8',
        timeout: 20_000,
        env: { ...process.env, CHERRY_TEST_RUN_DIR: directory }
      })
    ) as JSONReport
    const collect = (suites: JSONReportSuite[]): Array<{ id: string | undefined; tasks: string[]; phase: string }> =>
      suites.flatMap((suite) => [
        ...suite.specs.flatMap((spec) =>
          spec.tests.map((test) => ({
            id: test.annotations.find(({ type }) => type === 'regression-case')?.description,
            tasks: spec.tags,
            phase: basename(spec.file, '.test.ts')
          }))
        ),
        ...collect(suite.suites ?? [])
      ])
    expect(report.errors).toEqual([])
    const discovered = collect(report.suites)
    const selected = selectCases(selection).map(({ id, tasks, phase }) => ({ id, tasks, phase }))
    expect(discovered).toHaveLength(selected.length)
    for (const phase of PHASE_IDS) {
      expect(discovered.filter((test) => test.phase === phase)).toEqual(selected.filter((test) => test.phase === phase))
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps failed phase steps visible while allowing later phases to run', () => {
  const workflow = parse(readFileSync(resolve('.github/workflows/e2e-regression-test.yml'), 'utf8'))
  const phases = workflow.jobs.test.steps.filter((step: { name: string }) => step.name.startsWith('Phase -'))
  expect(phases.length).toBeGreaterThan(0)
  for (const phase of phases) {
    expect(Boolean(phase['continue-on-error'])).toBe(false)
    expect(
      runInNewContext(phase.if, {
        cancelled: () => false,
        steps: { launch: { outcome: 'success' }, cherryin_browser: { outcome: 'success' } }
      })
    ).toBe(true)
  }
})
