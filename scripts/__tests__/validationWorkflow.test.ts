import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { createPlan } from '../validation/plan.mjs'

const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'))
const repairWorkflow = parse(readFileSync('.github/workflows/nightly-ci-repair.yml', 'utf8'))
const verify = (gate: string, jobs: unknown, steps?: unknown, event = 'push') =>
  spawnSync(process.execPath, ['scripts/validation/verify.mjs', gate], {
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: event,
      VALIDATION_JOBS: JSON.stringify(jobs),
      VALIDATION_STEPS: JSON.stringify(steps)
    }
  }).status
const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('Nightly CI repair', () => {
  it('only runs Claude for a failed scheduled main run from the upstream repository', () => {
    expect(repairWorkflow.on.workflow_run).toEqual({
      workflows: [workflow.name],
      types: ['completed'],
      branches: ['main']
    })
    const matches = new Function('github', `return (${repairWorkflow.jobs.repair.if})`)
    const repository = 'CherryHQ/cherry-studio'
    const failedRun = {
      head_repository: { full_name: repository },
      head_branch: 'main',
      event: 'schedule',
      conclusion: 'failure'
    }
    const eligible = (overrides = {}, repo = repository) =>
      matches({ repository: repo, event: { workflow_run: { ...failedRun, ...overrides } } })
    expect(eligible()).toBe(true)
    for (const event of ['pull_request', 'push', 'workflow_dispatch']) expect(eligible({ event })).toBe(false)
    for (const conclusion of ['success', 'cancelled']) expect(eligible({ conclusion })).toBe(false)
    expect(eligible({ head_branch: 'release/v2.0.0' })).toBe(false)
    expect(eligible({ head_repository: { full_name: 'fork/cherry-studio' } })).toBe(false)
    expect(eligible({ head_repository: { full_name: 'fork/cherry-studio' } }, 'fork/cherry-studio')).toBe(false)
  })

  it('publishes only against the failed commit and rejects workflow edits', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-nightly-repair-'))
    directories.push(cwd)
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    mkdirSync(join(cwd, '.github/workflows'), { recursive: true })
    writeFileSync(join(cwd, '.github/workflows/ci.yml'), 'name: CI\n')
    writeFileSync(join(cwd, 'source.ts'), 'export const value = 1\n')
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
    const failed = git('rev-parse', 'HEAD').trim()
    const output = join(cwd, '.git', 'output')
    const apply = repairWorkflow.jobs['open-pr'].steps.find((step: { id?: string }) => step.id === 'apply').run
    const run = (sha: string) => {
      writeFileSync(output, '')
      return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', apply], {
        cwd,
        env: {
          ...process.env,
          FAILED_SHA: sha,
          RUNNER_TEMP: join(cwd, '.git'),
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: output
        }
      })
    }
    const patch = (path: string, contents: string) => {
      writeFileSync(join(cwd, path), contents)
      writeFileSync(join(cwd, '.git', 'nightly-repair.patch'), git('diff', '--binary'))
      git('restore', path)
    }
    patch('source.ts', 'export const value = 2\n')
    expect(run('0'.repeat(40)).status).toBe(0)
    expect(readFileSync(output, 'utf8')).not.toContain('ready=true')
    expect(git('diff', '--cached')).toBe('')
    expect(run(failed).status).toBe(0)
    expect(readFileSync(output, 'utf8')).toContain('ready=true')
    expect(git('show', ':source.ts')).toContain('value = 2')
    git('restore', '--staged', '--worktree', 'source.ts')
    patch('.github/workflows/ci.yml', 'name: changed\n')
    expect(run(failed).status).toBe(1)
    expect(readFileSync(output, 'utf8')).not.toContain('ready=true')
  })

  it.each([
    { available: 'true', status: 0 },
    { available: 'false', status: 1 }
  ])('handles unavailable Nightly logs when another failed job is readable: $available', ({ available, status }) => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-nightly-logs-'))
    directories.push(cwd)
    const gh = join(cwd, 'gh')
    writeFileSync(
      gh,
      `#!/bin/bash
case "$*" in
  'run view 123 --attempt 2 --log-failed --repo CherryHQ/cherry-studio')
    echo "log not found: 41" >&2
    exit 1
    ;;
  'api --paginate repos/CherryHQ/cherry-studio/actions/runs/123/attempts/2/jobs?per_page=100 '*)
    printf '%s\\t%s\\n' 41 'main-test (2/2)' 42 package-test
    ;;
  'run view 123 --attempt 2 --repo CherryHQ/cherry-studio --job 41 --log-failed')
    exit 1
    ;;
  'run view 123 --attempt 2 --repo CherryHQ/cherry-studio --job 42 --log-failed')
    if [[ "$PACKAGE_LOG_AVAILABLE" == true ]]; then
      echo "FAIL retained nightly regression"
    fi
    ;;
  *)
    exit 2
    ;;
esac
`,
      { mode: 0o755 }
    )
    const logStep = repairWorkflow.jobs.repair.steps.find(
      (step: { name?: string }) => step.name === 'Get failed Nightly logs'
    )
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', logStep.run], {
      cwd,
      env: {
        ...process.env,
        PATH: `${cwd}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'CherryHQ/cherry-studio',
        FAILED_RUN: '123',
        FAILED_ATTEMPT: '2',
        RUNNER_TEMP: cwd,
        PACKAGE_LOG_AVAILABLE: available
      }
    })
    const log = readFileSync(join(cwd, 'nightly-failures.log'), 'utf8')
    expect(result.status).toBe(status)
    expect(log).toContain('main-test (2/2)')
    if (status === 0) {
      expect(log).toContain('FAIL retained nightly regression')
    } else {
      expect(log).not.toContain('FAIL retained nightly regression')
    }
  })
})

describe('full CI validation', () => {
  it('uses eight Linux runners and two dedicated Windows sandbox runners', () => {
    const jobs = Object.entries<{
      'runs-on': string
      steps: { uses?: string }[]
      strategy?: { matrix: { os?: string[]; shard?: number[] } }
    }>(workflow.jobs)
    const runners = jobs
      .filter(([id]) => id !== 'affected-test-shard')
      .map(([, job]) => job)
      .filter((job) => job.steps.some((step) => step.uses === './.github/actions/setup-validation'))
      .flatMap((job) => {
        const matrix = job.strategy?.matrix
        return matrix?.os ?? Array.from({ length: matrix?.shard?.length ?? 1 }, () => job['runs-on'])
      })

    expect(runners.sort()).toEqual([
      'ubuntu-latest',
      'ubuntu-latest',
      'ubuntu-latest',
      'ubuntu-latest',
      'ubuntu-latest',
      'ubuntu-latest',
      'ubuntu-latest',
      'ubuntu-latest',
      'windows-11-arm',
      'windows-2025'
    ])
  })

  it('runs the complete selected package group without shard filters', () => {
    const job = workflow.jobs['package-test']
    expect(job.steps.find((step: { run?: string }) => step.run?.startsWith('pnpm check')).run).toBe(
      'pnpm check --group packages'
    )
  })

  it('covers both main/preload shards without cancelling siblings on failure', () => {
    const job = workflow.jobs['main-test-shard']
    expect(job.strategy).toEqual({ 'fail-fast': false, matrix: { shard: [1, 2] } })
    expect(job.steps.find((step: { run?: string }) => step.run?.startsWith('pnpm check')).run).toBe(
      'pnpm check --group main --shard=${{ matrix.shard }}/2'
    )
    expect(workflow.jobs['general-test'].needs).toContain('main-test-shard')
  })

  it('covers all three renderer shards without cancelling siblings on failure', () => {
    const job = workflow.jobs['renderer-test-shard']
    expect(job.strategy).toEqual({ 'fail-fast': false, matrix: { shard: [1, 2, 3] } })
    expect(job.steps.find((step: { run?: string }) => step.run?.startsWith('pnpm check')).run).toBe(
      'pnpm check --group renderer --shard=${{ matrix.shard }}/3'
    )
    expect(workflow.jobs['render-test'].needs).toContain('renderer-test-shard')
  })
})

describe('CI preparation and preflight', () => {
  const action = parse(readFileSync('.github/actions/setup-validation/action.yml', 'utf8'))
  const steps = action.runs.steps
  const step = (name: string) => steps.find((entry: { name?: string }) => entry.name === name)

  it.each([
    { enabled: true, hit: true, fail: '', commands: 'install:true', prepared: true },
    { enabled: true, hit: false, fail: '', commands: 'install:true\nrun:false', prepared: true },
    { enabled: true, hit: false, fail: 'run', commands: 'install:true\nrun:false', prepared: false },
    { enabled: true, hit: true, fail: 'install', commands: 'install:true', prepared: false },
    { enabled: false, hit: false, fail: '', commands: 'install:true', prepared: false }
  ])(
    'only marks workspace exports prepared after restore or build: %j',
    ({ enabled, hit, fail, commands, prepared }) => {
      const install = step('Install dependencies')
      const restore = step('Restore workspace build cache')
      const build = step('Build workspace exports')
      const mark = step('Mark workspace exports prepared')
      expect(steps.indexOf(install)).toBeLessThan(steps.indexOf(restore))
      expect(steps.indexOf(restore)).toBeLessThan(steps.indexOf(build))
      expect(steps.indexOf(build)).toBeLessThan(steps.indexOf(mark))
      expect(restore.if).toBe("inputs.build-workspace == 'true'")
      expect(build.if).toBe("inputs.build-workspace == 'true' && steps.workspace-build.outputs.cache-hit != 'true'")
      expect(mark.if).toBe("inputs.build-workspace == 'true'")

      const cwd = mkdtempSync(join(tmpdir(), 'cherry-ci-install-'))
      directories.push(cwd)
      writeFileSync(
        join(cwd, 'pnpm'),
        '#!/bin/sh\necho "$1:$VALIDATION_SKIP_WORKSPACE_BUILD" >> "$COMMANDS"\n[ "$1" != "$FAIL_STEP" ]\n',
        { mode: 0o755 }
      )
      const envFile = join(cwd, 'environment')
      const log = join(cwd, 'commands')
      for (const current of [install, ...(enabled && !hit ? [build] : []), ...(enabled ? [mark] : [])]) {
        const result = spawnSync('bash', ['-e', '-c', current.run], {
          cwd,
          env: {
            ...process.env,
            ...current.env,
            PATH: `${cwd}:${process.env.PATH}`,
            GITHUB_ENV: envFile,
            COMMANDS: log,
            FAIL_STEP: fail
          }
        })
        expect(result.status).toBe(
          (current === install && fail === 'install') || (current === build && fail === 'run') ? 1 : 0
        )
        if (result.status !== 0) break
      }
      expect(readFileSync(log, 'utf8').trim()).toBe(commands)
      expect(existsSync(envFile) ? readFileSync(envFile, 'utf8') : '').toBe(
        prepared ? 'VALIDATION_WORKSPACE_PREPARED=true\n' : ''
      )
    }
  )

  it('restores the same UI exports it saves on a cold build', () => {
    const paths = (name: string) => step(name).with.path.trim().split('\n')
    const saved = paths('Save workspace build cache')
    expect(saved).toContain('packages/ui/dist')
    expect(paths('Restore workspace build cache')).toEqual(saved)
  })

  it.each(['packages/agent-runtime-example', 'packages/ui'])(
    'invalidates the workspace cache when a %s input changes',
    (pkg) => {
      const cwd = mkdtempSync(join(tmpdir(), 'cherry-ci-cache-key-'))
      directories.push(cwd)
      const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
      mkdirSync(join(cwd, pkg, 'src'), { recursive: true })
      git('init', '-q')
      const before = `${pkg}/src/cli.ts`
      const after = `${pkg}/src/command.ts`
      writeFileSync(join(cwd, before), 'export {}')
      git('add', '.')
      const script = join(process.cwd(), 'scripts/validation/workspaceCacheKey.mjs')
      const key = () =>
        execFileSync(process.execPath, [script], {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64' }
        }).trim()
      const initial = key()
      for (const dir of ['dist', 'node_modules']) {
        mkdirSync(join(cwd, pkg, dir))
        writeFileSync(join(cwd, pkg, dir, 'generated.js'), 'generated')
      }
      git('add', '.')
      expect(key()).toBe(initial)
      git('mv', before, after)
      expect(readFileSync(join(cwd, after), 'utf8')).toBe('export {}')
      expect(key()).not.toBe(initial)
      git('mv', after, before)
      expect(key()).toBe(initial)
      writeFileSync(join(cwd, before), 'export const changed = true')
      expect(key()).not.toBe(initial)
    }
  )

  it('checks formatting without installing workspace dependencies', () => {
    const format = workflow.jobs.changes.steps.find((step: { name?: string }) => step.name === 'Check formatting')
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-ci-preflight-'))
    directories.push(cwd)
    const log = join(cwd, 'arguments')
    writeFileSync(join(cwd, 'pnpm'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$COMMAND_LOG"\n', { mode: 0o755 })
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', format.run], {
      env: { ...process.env, PATH: `${cwd}:${process.env.PATH}`, COMMAND_LOG: log }
    })
    expect(result.status).toBe(0)
    const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'dlx',
      `oxfmt@${manifest.devDependencies.oxfmt}`,
      '--check',
      '.'
    ])
    const setup = workflow.jobs['basic-checks'].steps.find((step: { id?: string }) => step.id === 'dependencies')
    expect(
      new Function('needs', 'cancelled', `return (${setup.if})`)(
        { changes: { result: 'failure', outputs: { repository: 'true', types: 'true', lint: 'true', i18n: 'true' } } },
        () => false
      )
    ).toBe(false)
  })

  it('reuses CI preflight formatting while still checking documentation', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-ci-format-'))
    directories.push(cwd)
    const pnpm = join(cwd, 'pnpm.cjs')
    writeFileSync(pnpm, 'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n")\n')
    const args = ['scripts/validation/run.mjs', '--group', 'repository']
    const options = {
      encoding: 'utf8' as const,
      env: { ...process.env, npm_execpath: pnpm, VALIDATION_PLAN: JSON.stringify(createPlan(['README.md'])) }
    }
    const local = spawnSync(process.execPath, args, options)
    expect(local.status).toBe(0)
    expect(local.stdout).toContain('["format:check"]')
    const repository = workflow.jobs['basic-checks'].steps.find(
      (step: { id?: string }) => step.id === 'repository-checks'
    )
    const ci = spawnSync(process.execPath, [args[0], ...repository.run.split(' ').slice(2)], options)
    expect(ci.status).toBe(0)
    expect(ci.stdout).not.toContain('["format:check"]')
    expect(ci.stdout).toContain('["docs:check"]')
  })

  it('downloads and verifies the actionlint release binary without pulling from Docker Hub', () => {
    for (const job of Object.values<{ steps?: { uses?: string }[] }>(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        expect(step.uses?.startsWith('docker://')).not.toBe(true)
      }
    }

    const lint = workflow.jobs.changes.steps.find(
      (step: { name?: string }) => step.name === 'Lint GitHub Actions workflows'
    )
    expect(lint).toMatchObject({
      if: "steps.plan.outputs.repository == 'true'",
      shell: 'bash',
      env: { SHELLCHECK_OPTS: '--severity=error' }
    })
    expect(lint.uses).toBeUndefined()

    const cwd = mkdtempSync(join(tmpdir(), 'cherry-ci-actionlint-'))
    directories.push(cwd)
    const curlLog = join(cwd, 'curl.log')
    const checksumLog = join(cwd, 'checksum.log')
    const actionlintLog = join(cwd, 'actionlint.log')

    writeFileSync(join(cwd, 'uname'), '#!/bin/sh\nif [ "$1" = "-m" ]; then printf "%s\\n" "$STUB_ARCH"; fi\n', {
      mode: 0o755
    })
    writeFileSync(
      join(cwd, 'curl'),
      [
        '#!/bin/sh',
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    -o) out="$2"; shift 2 ;;',
        '    https://*) printf "%s\\n" "$1" > "$CURL_LOG"; shift ;;',
        '    *) shift ;;',
        '  esac',
        'done',
        'printf "stub-archive" > "$out"'
      ].join('\n') + '\n',
      { mode: 0o755 }
    )
    writeFileSync(join(cwd, 'sha256sum'), '#!/bin/sh\ncat > "$CHECKSUM_LOG"\nexit "${STUB_SHA256_EXIT:-0}"\n', {
      mode: 0o755
    })
    writeFileSync(
      join(cwd, 'tar'),
      [
        '#!/bin/sh',
        'dir=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "-C" ]; then dir="$2"; shift 2; continue; fi',
        '  shift',
        'done',
        'cat <<\'EOF\' > "$dir/actionlint"',
        '#!/bin/sh',
        'printf "%s\\n" "$@" > "$ACTIONLINT_LOG"',
        'EOF',
        'chmod +x "$dir/actionlint"'
      ].join('\n') + '\n',
      { mode: 0o755 }
    )

    const runLint = (arch: string, sha256Exit = 0) =>
      spawnSync('bash', ['-e', '-o', 'pipefail', '-c', lint.run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${cwd}:${process.env.PATH}`,
          STUB_ARCH: arch,
          STUB_SHA256_EXIT: String(sha256Exit),
          CURL_LOG: curlLog,
          CHECKSUM_LOG: checksumLog,
          ACTIONLINT_LOG: actionlintLog
        }
      })

    for (const [machine, arch, digest] of [
      ['x86_64', 'amd64', '8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8'],
      ['aarch64', 'arm64', '325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6']
    ] as const) {
      const result = runLint(machine)
      expect(result.status).toBe(0)
      expect(readFileSync(curlLog, 'utf8').trim()).toBe(
        `https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_${arch}.tar.gz`
      )
      expect(readFileSync(checksumLog, 'utf8').trim()).toMatch(
        new RegExp(`^${digest}  .+/actionlint_1\\.7\\.12_linux_${arch}\\.tar\\.gz$`)
      )
      expect(readFileSync(actionlintLog, 'utf8').trim().split('\n')).toEqual(['-color'])
    }

    expect(runLint('x86_64', 1).status).not.toBe(0)
    expect(runLint('s390x').status).not.toBe(0)
  })
})

describe('CI validation planning', () => {
  it('requires Linux namespace preflight and native sandbox acceptance', () => {
    const job = workflow.jobs['platform-test']
    expect(job.strategy.matrix.os).toContain('ubuntu-latest')
    const steps = job.steps.filter(
      (step: { if?: string }) =>
        !step.if || new Function('matrix', 'runner', `return (${step.if})`)({ os: 'ubuntu-latest' }, { os: 'Linux' })
    )
    const commands = steps.map((step: { run?: string }) => step.run ?? '').join('\n')
    expect(commands).toContain('bwrap --unshare-user --unshare-pid --unshare-net')
    expect(commands).toContain('tests/acceptance/linux.test.ts')
    expect(commands).toContain('tests/acceptance/cli.test.ts')
    expect(
      steps.find((step: { name?: string }) => step.name === 'Linux sandbox contracts and RPC').env.SANDBOX_LINUX_TESTS
    ).toBe('1')
    expect(workflow.jobs['general-test'].needs).toContain('platform-test')
  })

  it('keeps Windows native acceptance required on Windows 11 and off the Server contract runner', () => {
    const job = workflow.jobs['platform-test']
    expect(job.strategy.matrix.os).toEqual(['ubuntu-latest', 'windows-2025', 'windows-11-arm'])
    expect(job.steps.some((step: { run?: string }) => step.run?.includes('pnpm check --group platform'))).toBe(false)
    expect(workflow.jobs['general-test'].needs).toContain('platform-test')
    const commands = (os: string) =>
      job.steps
        .filter(
          (step: { if?: string }) =>
            !step.if || new Function('matrix', 'runner', `return (${step.if})`)({ os }, { os: 'Windows' })
        )
        .map((step: { run?: string }) => step.run ?? '')
        .join('\n')
    const server = commands('windows-2025')
    expect(server).toContain('pnpm --dir packages/sandbox exec vitest run --config vitest.config.ts tests/contracts/')
    expect(server).not.toMatch(/setup:windows|host-prep|tests\/acceptance|tests\/windows\.test/)
    const native = commands('windows-11-arm')
    for (const file of [
      'tests/cli.test.ts',
      'tests/rpc.test.ts',
      'tests/windows.test.ts',
      'tests/acceptance/cli.test.ts',
      'tests/acceptance/windowsHost.test.ts'
    ])
      expect(native).toContain(file)
    expect(native).not.toMatch(/setup:windows|host-prep/)
    expect(job['continue-on-error']).toBeUndefined()
    expect(job.steps.some((step: Record<string, unknown>) => step['continue-on-error'])).toBe(false)
  })

  it('selects a manual branch diff and retains full main, release and nightly validation', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-ci-plan-'))
    directories.push(cwd)
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    const commit = (message: string) => {
      git('add', '.')
      git('-c', 'commit.gpgsign=false', 'commit', '-qm', message)
      return git('rev-parse', 'HEAD')
    }
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    git('remote', 'add', 'origin', cwd)
    cpSync('scripts/validation', join(cwd, 'scripts/validation'), { recursive: true })
    const base = commit('base')
    git('checkout', '-qb', 'feature')
    mkdirSync(join(cwd, 'src/renderer'), { recursive: true })
    writeFileSync(join(cwd, 'src/renderer/app.ts'), 'export const value = 1')
    commit('renderer change')
    writeFileSync(join(cwd, 'README.md'), 'docs')
    commit('docs')
    git('checkout', 'main')
    git('-c', 'commit.gpgsign=false', 'merge', '--no-ff', 'feature', '-m', 'merge')
    const script = workflow.jobs.changes.steps.find((step: { id?: string }) => step.id === 'plan').run
    const run = (event: string, ref = 'refs/heads/main', scope = 'affected', target = 'main') => {
      const output = join(cwd, '.git', 'validation-output')
      writeFileSync(output, '')
      execFileSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
        cwd,
        env: {
          ...process.env,
          VALIDATION_PLAN: '',
          EVENT_NAME: event,
          MAIN_BASE_SHA: '',
          SCOPE: scope,
          TARGET_BRANCH: target,
          GITHUB_REF: ref,
          GITHUB_OUTPUT: output
        }
      })
      return JSON.parse(
        readFileSync(output, 'utf8')
          .split('\n')
          .find((line) => line.startsWith('plan='))!
          .slice(5)
      )
    }
    for (const event of ['pull_request', 'push']) {
      const plan = run(event)
      expect(plan.tasks).toEqual(expect.arrayContaining(['docs', 'lint', 'types-web']))
      expect(plan.projects).toEqual([])
      expect(plan.platform).toBe(false)
    }
    expect(workflow.on.schedule.length).toBeGreaterThan(0)
    const full = createPlan([], 'Full validation')
    const releaseRef = 'refs/heads/release/v2.0.0'
    for (const plan of [run('push', releaseRef), run('schedule'), run('workflow_dispatch')]) {
      expect(plan).toMatchObject({ tasks: full.tasks, projects: full.projects, platform: true })
    }
    git('update-ref', 'refs/remotes/origin/parent', base)
    const branch = 'refs/heads/feature'
    expect(run('workflow_dispatch', branch, 'affected', 'parent')).toMatchObject({
      tasks: expect.arrayContaining(['lint', 'types-web']),
      projects: [],
      platform: false
    })
    for (const plan of [run('workflow_dispatch', branch, 'full'), run('workflow_dispatch', releaseRef)]) {
      expect(plan.projects).toEqual(full.projects)
    }
    expect(() => run('workflow_dispatch', branch, 'affected', 'missing')).toThrow()
    const fallback = run('push')
    expect(fallback.tasks).toContain('types-node')
    expect(fallback.projects).toEqual([])
    expect(fallback.platform).toBe(false)
    git('checkout', '-qb', 'docs-only', base)
    writeFileSync(join(cwd, 'README.md'), 'docs only')
    commit('docs only')
    expect(run('pull_request').tasks).toEqual(['format', 'docs'])
    expect(run('push', releaseRef)).toMatchObject({ projects: full.projects, platform: true })
  })

  it('covers a superseded main push from the last validated ancestor', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cherry-main-coverage-'))
    directories.push(directory)
    const upstream = join(directory, 'upstream')
    const checkout = join(directory, 'checkout')
    mkdirSync(upstream)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: upstream, encoding: 'utf8' }).trim()
    const commit = (name: string) => {
      git('add', '.')
      git('-c', 'commit.gpgsign=false', 'commit', '-qm', name)
      return git('rev-parse', 'HEAD')
    }
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    git('config', 'uploadpack.allowReachableSHA1InWant', 'true')
    cpSync('scripts/validation', join(upstream, 'scripts/validation'), { recursive: true })
    const baseline = commit('last successful main push')
    mkdirSync(join(upstream, 'src/renderer'), { recursive: true })
    const changedSource = 'src/renderer/affected.ts'
    writeFileSync(join(upstream, changedSource), 'export const value = 1')
    const replaced = commit('push whose pending CI is replaced')
    writeFileSync(join(upstream, 'README.md'), 'docs only')
    const head = commit('latest push')
    git('clone', '-q', '--no-local', '--depth=2', upstream, checkout)
    git('checkout', '-qb', 'unrelated', baseline)
    writeFileSync(join(upstream, 'README.md'), 'unrelated history')
    const unrelated = commit('different branch')
    git('checkout', '-q', 'main')

    writeFileSync(
      join(directory, 'gh'),
      `#!/bin/bash
case "$*" in
  'api repos/CherryHQ/cherry-studio/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1')
    [[ -n "$RUN_HISTORY" ]] || exit 1
    printf '%s' "$RUN_HISTORY"
    ;;
  'api repos/CherryHQ/cherry-studio/actions/runs/123/attempts/2/jobs?per_page=100')
    printf '%s' "$JOB_HISTORY"
    ;;
  *)
    exit 1
    ;;
esac
`,
      { mode: 0o755 }
    )
    const trustedRun = {
      id: 123,
      run_attempt: 2,
      event: 'push',
      head_branch: 'main',
      conclusion: 'success',
      head_sha: baseline,
      head_repository: { full_name: 'CherryHQ/cherry-studio' }
    }
    const successfulJobs = [
      {
        name: 'changes',
        conclusion: 'success',
        steps: [{ name: 'Main cumulative static validation v1', conclusion: 'success' }]
      },
      ...['basic-checks', 'general-test', 'render-test'].map((name) => ({ name, conclusion: 'success' }))
    ]
    const plan = (history: unknown[] | undefined, jobs: unknown[]) => {
      const output = join(checkout, '.git', 'validation-output')
      const env = {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'CherryHQ/cherry-studio',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: head,
        GITHUB_OUTPUT: output,
        EVENT_NAME: 'push',
        BEFORE_SHA: replaced,
        VALIDATION_PLAN: '',
        RUN_HISTORY: history ? JSON.stringify({ workflow_runs: history }) : '',
        JOB_HISTORY: JSON.stringify({ jobs })
      }
      const step = (id: string) => workflow.jobs.changes.steps.find((entry: { id?: string }) => entry.id === id)?.run
      const run = (script: string, variables = {}) =>
        execFileSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd: checkout, env: { ...env, ...variables } })
      writeFileSync(output, '')
      const chooseBase = step('main-base')
      if (chooseBase) run(chooseBase)
      const selected = /^sha=(.*)$/m.exec(readFileSync(output, 'utf8'))?.[1] ?? ''
      run(step('plan'), { MAIN_BASE_SHA: selected })
      const planValue = /^plan=(.*)$/m.exec(readFileSync(output, 'utf8'))?.[1] ?? ''
      return JSON.parse(planValue)
    }

    const cumulative = plan([trustedRun], successfulJobs)
    expect(cumulative.reasons['types-web'] ?? []).toContain(changedSource)
    expect(cumulative.reasons.docs).toContain('README.md')
    expect(cumulative.tasks).not.toContain('types-node')
    expect(cumulative.projects).toEqual([])
    expect(cumulative.platform).toBe(false)
    expect(plan([{ ...trustedRun, head_sha: replaced }], successfulJobs).tasks).toEqual(['format', 'docs'])

    const full = createPlan([], 'Explicit full validation')
    for (const fallback of [
      plan([], successfulJobs),
      plan(undefined, successfulJobs),
      plan([{ ...trustedRun, head_sha: unrelated }], successfulJobs),
      plan([{ ...trustedRun, head_sha: head }], successfulJobs),
      plan([{ ...trustedRun, conclusion: 'cancelled' }], successfulJobs),
      plan([trustedRun], [{ ...successfulJobs[0], steps: [] }, ...successfulJobs.slice(1)]),
      plan(
        [trustedRun],
        successfulJobs.filter((job) => job.name !== 'basic-checks')
      )
    ]) {
      expect(fallback).toMatchObject({ tasks: full.tasks, projects: [], platform: false })
    }
  })

  it('fails test gates on missing classification and failed, cancelled, skipped or missing dependencies', () => {
    for (const [name, gate] of [
      ['general-test', 'general'],
      ['render-test', 'renderer']
    ]) {
      const job = workflow.jobs[name]
      const dependencies = job.needs.filter((id: string) => id !== 'affected-test-shard')
      const jobs = Object.fromEntries(dependencies.map((dependency: string) => [dependency, { result: 'success' }]))
      if (gate === 'general') jobs['affected-test-shard'] = { result: 'skipped' }
      jobs.changes = { result: 'success', outputs: { plan: JSON.stringify(createPlan(['package.json'])) } }
      expect(verify(gate, jobs)).toBe(0)
      for (const dependency of dependencies) {
        for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
          jobs[dependency].result = result
          expect(verify(gate, jobs)).not.toBe(0)
        }
        jobs[dependency].result = 'success'
      }
      jobs.changes.outputs.plan = JSON.stringify(createPlan(['README.md']))
      for (const dependency of job.needs.filter((id: string) => id !== 'changes')) jobs[dependency].result = 'skipped'
      expect(verify(gate, jobs)).toBe(0)
    }
  })

  it('accepts omitted native jobs for portable changes while requiring Linux consumer tests', () => {
    const jobs = Object.fromEntries(
      workflow.jobs['general-test'].needs.map((dependency: string) => [dependency, { result: 'success' }])
    )
    jobs.changes = {
      result: 'success',
      outputs: { plan: JSON.stringify(createPlan(['packages/web-search/src/providers/tavily.ts'])) }
    }
    jobs['platform-test'].result = 'skipped'
    jobs['affected-test-shard'].result = 'skipped'
    expect(verify('general', jobs)).toBe(0)
    for (const dependency of ['main-test-shard', 'package-test']) {
      jobs[dependency].result = 'skipped'
      expect(verify('general', jobs)).not.toBe(0)
      jobs[dependency].result = 'success'
    }
  })

  it('uses actual step outcomes to reject every unsuccessful or missing planned basic group', () => {
    const jobs = {
      changes: {
        result: 'success' as string | undefined,
        outputs: { plan: JSON.stringify(createPlan(['package.json'])) }
      }
    }
    const steps: Record<string, { outcome?: string; conclusion?: string }> = Object.fromEntries(
      ['repository-result', 'type-checks', 'lint-checks', 'i18n-checks'].map((id) => [id, { outcome: 'success' }])
    )
    expect(verify('basic', jobs, steps)).toBe(0)
    for (const id of Object.keys(steps)) {
      for (const outcome of ['failure', 'cancelled', 'skipped', undefined]) {
        steps[id] = { outcome, conclusion: 'success' }
        expect(verify('basic', jobs, steps)).not.toBe(0)
      }
      const saved = steps[id]
      delete steps[id]
      expect(verify('basic', jobs, steps)).not.toBe(0)
      steps[id] = { ...saved, outcome: 'success' }
    }
    for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
      jobs.changes.result = result
      expect(verify('basic', jobs, steps)).not.toBe(0)
    }
    jobs.changes.result = 'success'
    expect(verify('basic', jobs)).not.toBe(0)
    expect(verify('basic', {}, steps)).not.toBe(0)
    jobs.changes.outputs.plan = JSON.stringify(createPlan(['README.md']))
    for (const id of ['type-checks', 'lint-checks', 'i18n-checks']) steps[id].outcome = 'skipped'
    expect(verify('basic', jobs, steps)).toBe(0)
    jobs.changes.outputs.plan = JSON.stringify({ tasks: ['types-node'], projects: [] })
    steps['repository-result'].outcome = 'skipped'
    steps['type-checks'].outcome = 'success'
    expect(verify('basic', jobs, steps)).toBe(0)
  })
})

describe('affected PR test shards', () => {
  it('keeps static checks and skips shards only for internal renderer changes tested against the stack parent', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-local-pr-'))
    directories.push(cwd)
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    const commit = () => {
      git('add', '.')
      git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')
    }
    git('init', '-q', '-b', 'parent')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    cpSync('scripts/validation', join(cwd, 'scripts/validation'), { recursive: true })
    mkdirSync(join(cwd, 'src/renderer/pages'), { recursive: true })
    writeFileSync(join(cwd, 'shared.ts'), 'export const value = 1')
    commit()
    const base = git('rev-parse', 'HEAD')
    git('checkout', '-qb', 'feature')
    writeFileSync(join(cwd, 'src/renderer/pages/Page.tsx'), 'export const Page = () => null')
    commit()
    writeFileSync(join(cwd, 'README.md'), 'docs')
    commit()

    const output = join(cwd, '.git', 'output')
    const repo = 'CherryHQ/cherry-studio'
    const classify = (head = repo, target = 'parent') => {
      writeFileSync(output, '')
      execFileSync(
        process.execPath,
        ['scripts/validation/run.mjs', '--base', base, '--committed', '--no-tests', '--github-output'],
        {
          cwd,
          env: {
            ...process.env,
            VALIDATION_PLAN: '',
            GITHUB_OUTPUT: output,
            GITHUB_EVENT_NAME: 'pull_request',
            GITHUB_REPOSITORY: repo,
            PR_HEAD_REPO: head,
            GITHUB_BASE_REF: target
          }
        }
      )
      return Object.fromEntries(
        readFileSync(output, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split(/=(.*)/))
      )
    }
    const outputs = classify()
    expect(outputs.lint).toBe('true')
    expect(outputs.types).toBe('true')
    expect(outputs.local_tests).toBe('true')
    const jobs = {
      changes: { result: 'success', outputs },
      'affected-test-shard': { result: 'skipped' },
      'renderer-test-shard': { result: 'skipped' },
      'main-test-shard': { result: 'skipped' },
      'package-test': { result: 'skipped' },
      'platform-test': { result: 'skipped' }
    }
    expect(verify('general', jobs, undefined, 'pull_request')).toBe(0)
    jobs['affected-test-shard'].result = 'failure'
    expect(verify('general', jobs, undefined, 'pull_request')).not.toBe(0)
    for (const other of [
      classify('fork/cherry-studio'),
      classify(''),
      classify(repo, ''),
      classify(repo, 'release/v2')
    ]) {
      expect(other.local_tests).toBe('false')
    }

    git('checkout', '-q', 'parent')
    writeFileSync(join(cwd, 'upstream.ts'), 'export {}')
    commit()
    git('checkout', '-q', 'feature')
    const pnpm = join(cwd, '.git', 'pnpm.cjs')
    writeFileSync(pnpm, 'console.log(JSON.stringify(process.argv.slice(2)));process.exit(7)')
    const local = () =>
      spawnSync(process.execPath, ['scripts/validation/run.mjs', '--pr-tests', '--base', 'parent'], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, npm_execpath: pnpm, VALIDATION_WORKSPACE_PREPARED: 'true' }
      })
    const result = local()
    expect(result.stdout).toContain(JSON.stringify(['exec', 'vitest', 'run', '--changed', base]))
    expect(result.status).toBe(7)
    git('mv', 'shared.ts', 'src/renderer/pages/moved.ts')
    expect(local().stderr).toContain('clean working tree')
    commit()
    expect(classify().local_tests).toBe('false')
  })

  it('starts the matrix for incremental dispatches and lint-selected PRs without a local test plan', () => {
    const job = workflow.jobs['affected-test-shard']
    const selected = new Function('github', 'needs', `return (${job.if})`)
    const runsOn = (event_name: string, lint: boolean, local_tests?: string, test_base = '') =>
      selected({ event_name }, { changes: { outputs: { lint: String(lint), local_tests, test_base } } })
    expect(runsOn('workflow_dispatch', true, 'false', 'abc')).toBe(true)
    expect(runsOn('pull_request', true)).toBe(true)
    expect(runsOn('pull_request', true, 'true')).toBe(false)
    expect(runsOn('pull_request', false)).toBe(false)
    for (const event of ['push', 'schedule', 'workflow_dispatch']) expect(runsOn(event, true)).toBe(false)
  })

  it('sizes shards against the first parent for PRs and the selected merge base for manual runs', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-ci-shards-'))
    directories.push(cwd)
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
    const commit = () => {
      git('add', '.')
      git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')
    }
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    const source = join(cwd, 'source.ts')
    const output = join(cwd, '.git', 'output')
    writeFileSync(source, '// old line\n')
    commit()
    const base = git('rev-parse', 'HEAD').trim()
    const script = workflow.jobs.changes.steps.find((step: { id?: string }) => step.id === 'affected-test-shards').run

    for (const [lines, shards] of [
      [499, '[1]'],
      [500, '[1,2]'],
      [1999, '[1,2]'],
      [2000, '[1,2,3]']
    ] as const) {
      git('checkout', '--detach', '--quiet', base)
      writeFileSync(source, '// new line\n'.repeat(lines - 1))
      commit()
      const selectShards = (testBase: string) => {
        writeFileSync(output, '')
        execFileSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
          cwd,
          env: { ...process.env, GITHUB_OUTPUT: output, TEST_BASE: testBase }
        })
        return readFileSync(output, 'utf8').trim()
      }
      expect(selectShards('')).toBe(`shards=${shards}`)
      git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'follow-up')
      expect(selectShards('')).toBe('shards=[1]')
      expect(selectShards(base)).toBe(`shards=${shards}`)
    }
  })

  it('requires affected tests for PRs with lint selected even when the full test plan is empty', () => {
    const jobs = {
      changes: {
        result: 'success',
        outputs: { plan: JSON.stringify({ tasks: ['lint'], projects: [], platform: false }) }
      },
      'affected-test-shard': { result: 'success' as string | undefined },
      'renderer-test-shard': { result: 'skipped' },
      'main-test-shard': { result: 'skipped' },
      'package-test': { result: 'skipped' },
      'platform-test': { result: 'skipped' }
    }
    expect(verify('general', jobs, undefined, 'pull_request')).toBe(0)
    for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
      jobs['affected-test-shard'].result = result
      expect(verify('general', jobs, undefined, 'pull_request')).not.toBe(0)
    }
    jobs['affected-test-shard'].result = 'skipped'
    expect(verify('general', jobs)).toBe(0)
    const manual = { ...jobs, changes: { ...jobs.changes, outputs: { ...jobs.changes.outputs, test_base: 'abc' } } }
    expect(verify('general', manual, undefined, 'workflow_dispatch')).not.toBe(0)
    jobs['affected-test-shard'].result = 'success'
    expect(verify('general', manual, undefined, 'workflow_dispatch')).toBe(0)
    jobs['affected-test-shard'].result = 'skipped'
    jobs.changes.outputs.plan = JSON.stringify(createPlan(['README.md']))
    expect(verify('general', jobs, undefined, 'pull_request')).toBe(0)
  })
})

describe('basic checks in one runner', () => {
  const job = workflow.jobs['basic-checks']
  it('shares one install and verifies outcomes in the same required job without suppressing failures', () => {
    expect(job.needs).toBe('changes')
    expect(
      job.steps.filter((step: { uses?: string }) => step.uses === './.github/actions/setup-validation')
    ).toHaveLength(1)
    expect(job.steps.some((step: Record<string, unknown>) => step['continue-on-error'])).toBe(false)
    expect(job.steps.find((step: { id?: string }) => step.id === 'repository-result').if).toContain(
      "steps.repository-checks.outcome == 'success'"
    )
    const gate = job.steps.find((step: { run?: string }) => step.run === 'node scripts/validation/verify.mjs basic')
    expect(gate.env.VALIDATION_STEPS).toBe('${{ toJSON(steps) }}')
    expect(
      new Function('cancelled', 'success', `return (${gate.if})`)(
        () => false,
        () => false
      )
    ).toBe(true)
    expect(
      new Function('cancelled', 'success', `return (${gate.if})`)(
        () => true,
        () => false
      )
    ).toBe(false)
  })

  it.each([
    ['types', 'type-checks'],
    ['lint', 'lint-checks'],
    ['i18n', 'i18n-sync'],
    ['i18n', 'i18n-checks'],
    ['repository', 'repository-checks']
  ])('preserves %s selection and readiness for %s', (group, id) => {
    const needs = { changes: { outputs: { [group]: 'true' } } }
    const step = job.steps.find((step: { id?: string }) => step.id === id)
    if (id !== 'i18n-sync' && id !== 'repository-checks') expect(step.run).toBe(`pnpm check --group ${group}`)
    const condition = step.if.replaceAll('steps.i18n-sync', "steps['i18n-sync']")
    const selected = (outcome: string, cancelled: boolean) =>
      new Function('needs', 'steps', 'cancelled', 'success', `return (${condition})`)(
        needs,
        { dependencies: { outcome }, 'i18n-sync': { outcome } },
        () => cancelled,
        () => false
      )
    expect(selected('success', false)).toBe(true)
    needs.changes.outputs[group] = 'false'
    expect(selected('success', false)).toBe(false)
    if (group !== 'repository') {
      needs.changes.outputs[group] = 'true'
      expect(condition).toContain('!cancelled()')
      expect(selected('failure', false)).toBe(false)
      expect(selected('success', true)).toBe(false)
    }
  })
})

// A failed dependency must still reach its gate; a cancelled workflow must not allocate another runner.
describe('required gate scheduling', () => {
  it.each([
    ['successful dependencies', 'success', 'pull_request', false, false, true],
    ['failed dependencies', 'failure', 'pull_request', false, false, true],
    ['skipped dependencies', 'skipped', 'pull_request', false, false, true],
    ['workflow cancellation', 'success', 'pull_request', false, true, false],
    ['draft pull request', 'success', 'pull_request', true, false, false],
    ['manual validation', 'success', 'workflow_dispatch', false, false, true]
  ])('handles %s with the upstream cancellation condition', (_name, dependency, event, draft, cancelled, expected) => {
    for (const name of ['basic-checks', 'general-test', 'render-test']) {
      const condition = workflow.jobs[name].if.replace(/^\$\{\{\s*|\s*\}\}$/g, '')
      expect(condition).toContain('!cancelled()')
      const selected = new Function('github', 'needs', 'cancelled', 'success', `return (${condition})`)(
        { event_name: event, event: { pull_request: { draft } } },
        { changes: { outputs: { test_base: '' } } },
        () => cancelled,
        () => dependency === 'success'
      )
      expect(selected).toBe(expected && !(name === 'render-test' && event === 'pull_request'))
    }
  })
})

describe('CI runner allocation', () => {
  it('sends one signed card without installing dependencies and rejects Feishu errors', () => {
    const script = workflow.jobs.notify.steps.find(
      (step: { env?: { FEISHU_WEBHOOK_URL?: string } }) => step.env?.FEISHU_WEBHOOK_URL
    ).run
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-notify-'))
    directories.push(cwd)
    const stub = join(cwd, 'stub.cjs')
    writeFileSync(
      stub,
      `global.fetch = async (url, options) => {
      const body = JSON.parse(options.body)
      if (body.sign !== require('node:crypto').createHmac('sha256',body.timestamp+'\\nfixture').digest('base64')) throw Error('unsigned')
      console.log(body.card.elements[0].text.content)
      return {ok:true,json:async()=>({code:Number(process.env.CODE)})}
    }`
    )
    const run = (code: string) =>
      spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
        cwd,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          NODE_OPTIONS: '--require=./stub.cjs',
          CODE: code,
          FEISHU_WEBHOOK_SECRET: 'fixture',
          FEISHU_WEBHOOK_URL: 'https://example.invalid',
          RUN_URL: 'https://example.invalid/run',
          COMMIT_SHA: '0123456789',
          COMMIT_MSG: '$(exit 42)'
        }
      })
    const success = run('0')
    expect(success.status, success.stderr).toBe(0)
    expect(success.stdout).toContain('$(exit 42)')
    expect(success.stdout).toContain('0123456')
    expect(run('999').status).toBe(1)
  })
  it('verifies renderer outcomes inside the general gate for PRs', () => {
    const gate = workflow.jobs['general-test']
    expect(gate.needs).toContain('renderer-test-shard')
    const renderer = workflow.jobs['render-test']
    const eligible = new Function(
      'github',
      'needs',
      'cancelled',
      'return (' + renderer.if.replace(/^\$\{\{ | \}\}$/g, '') + ')'
    )
    const needs = { changes: { outputs: { test_base: '' } } }
    expect(
      eligible({ event_name: 'pull_request', event: { pull_request: { draft: false } } }, needs, () => false)
    ).toBe(false)
    expect(eligible({ event_name: 'push' }, needs, () => false)).toBe(true)
    needs.changes.outputs.test_base = 'abc'
    expect(eligible({ event_name: 'workflow_dispatch' }, needs, () => false)).toBe(false)
  })

  it('limits plugin drafts and retains full validation for tools or mixed changes', () => {
    const schemas = parse(readFileSync('.github/workflows/plugin-schemas.yml', 'utf8'))
    expect(schemas.on.pull_request.types).toContain('ready_for_review')
    const generate = schemas.jobs.generate
    const eligible = new Function('github', 'return (' + generate.if + ')')
    expect(eligible({ event_name: 'pull_request', event: { pull_request: { draft: true } } })).toBe(false)
    expect(eligible({ event_name: 'workflow_dispatch' })).toBe(true)
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-plugin-scope-'))
    directories.push(cwd)
    const git = (...args: string[]) => execFileSync('git', args, { cwd })
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'base')
    const script = generate.steps.find((step: { id?: string }) => step.id === 'scope').run
    for (const [file, expected] of [
      ['packages/ui/src/button.tsx', 'true'],
      ['packages/plugin-cli/src/build.ts', 'false']
    ]) {
      mkdirSync(join(cwd, file, '..'), { recursive: true })
      writeFileSync(join(cwd, file), 'export {}')
      git('add', '.')
      git('-c', 'commit.gpgsign=false', 'commit', ...(expected === 'false' ? ['--amend'] : []), '-qm', 'fixture')
      const output = join(cwd, '.git', 'output')
      writeFileSync(output, '')
      execFileSync('bash', ['-eo', 'pipefail', '-c', script], { cwd, env: { ...process.env, GITHUB_OUTPUT: output } })
      expect(readFileSync(output, 'utf8').trim()).toBe('ui_only=' + expected)
    }
  })
})
