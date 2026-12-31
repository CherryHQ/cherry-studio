import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import {
  changedFiles,
  checkTasks,
  createPlan,
  isLocalPrTestScope,
  isRendererTranslationValueOnly,
  selectedGroups,
  testProjects
} from './plan.mjs'

const { values } = parseArgs({
  options: {
    all: { type: 'boolean' },
    plan: { type: 'boolean' },
    json: { type: 'boolean' },
    base: { type: 'string', default: 'origin/main' },
    head: { type: 'string', default: 'HEAD' },
    committed: { type: 'boolean' },
    group: { type: 'string' },
    shard: { type: 'string' },
    'format-checked': { type: 'boolean' },
    'no-tests': { type: 'boolean' },
    'github-output': { type: 'boolean' },
    'pr-tests': { type: 'boolean' },
    'preview-locale-fast-path': { type: 'boolean' }
  }
})
const root = fileURLToPath(new URL('../../', import.meta.url))
if (values['pr-tests']) {
  if (Object.keys(values).some((key) => !['base', 'head', 'pr-tests', 'plan'].includes(key)) || values.head !== 'HEAD')
    throw new Error('Use pnpm check --pr-tests --base <target> [--plan]')
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  if (git('status', '--porcelain', '--untracked-files=normal')) throw new Error('PR tests require a clean working tree')
  const target = git('rev-parse', '--verify', '--end-of-options', values.base + '^{commit}')
  const head = git('rev-parse', 'HEAD')
  const base = git('merge-base', target, head)
  console.log(`PR tests: head=${head} target=${target} base=${base}`)
  if (!isLocalPrTestScope(changedFiles(root, base, head, false))) {
    console.log('Outside local PR test scope. Follow the standard validation plan.')
    process.exit(0)
  }
  if (values.plan) {
    console.log('Local affected tests required for same-repository development PRs.')
    process.exit(0)
  }
  if (process.env.VALIDATION_WORKSPACE_PREPARED !== 'true') run(['run', 'postinstall'])
  run(['exec', 'vitest', 'run', '--changed', base])
  process.exit(0)
}
if (values['preview-locale-fast-path']) {
  console.log(isRendererTranslationValueOnly(root, values.base, values.head) ? 'candidate' : 'standard')
  process.exit(0)
}
const groups = ['repository', 'lint', 'types', 'i18n', 'main', 'renderer', 'packages', 'platform', 'checks', 'tests']
if (values.group && !groups.includes(values.group)) throw new Error(`Unknown validation group: ${values.group}`)
if (values.shard && !/^\d+\/\d+$/.test(values.shard)) throw new Error('Expected --shard=N/M')

let plan
if (process.env.VALIDATION_PLAN) {
  plan = JSON.parse(process.env.VALIDATION_PLAN)
  if (
    !Array.isArray(plan.tasks) ||
    !Array.isArray(plan.projects) ||
    typeof plan.platform !== 'boolean' ||
    plan.tasks.some((task) => !Object.hasOwn(checkTasks, task)) ||
    plan.projects.some((project) => !testProjects.includes(project))
  )
    throw new Error('Invalid validation plan')
} else if (values.all) {
  plan = createPlan([], 'Explicit full validation')
} else {
  try {
    const files = changedFiles(root, values.base, values.head, !values.committed)
    plan = createPlan(files)
    const { GITHUB_EVENT_NAME, GITHUB_BASE_REF, PR_HEAD_REPO, GITHUB_REPOSITORY } = process.env
    if (
      values['github-output'] &&
      values.committed &&
      GITHUB_EVENT_NAME === 'pull_request' &&
      GITHUB_BASE_REF &&
      !GITHUB_BASE_REF.startsWith('release/') &&
      PR_HEAD_REPO &&
      PR_HEAD_REPO === GITHUB_REPOSITORY &&
      isLocalPrTestScope(files)
    ) {
      plan.localTests = true
    }
  } catch {
    plan = createPlan([], `Full validation: comparison history unavailable (${values.base})`)
  }
}
if (values['no-tests']) plan = { ...plan, projects: [], platform: false }

if (values['github-output']) {
  if (!process.env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is required')
  const scope = createHash('sha256')
    .update(JSON.stringify([plan.tasks, plan.projects, plan.platform]))
    .digest('hex')
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `scope=${scope}\nlocal_tests=${plan.localTests === true}\nplan=${JSON.stringify(plan)}\n${Object.entries(
      selectedGroups(plan)
    )
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n`
  )
}
if (values.json) process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
else {
  for (const task of plan.tasks)
    process.stdout.write(`${task}: ${plan.reasons?.[task]?.join(', ') ?? 'Selected by CI plan'}\n`)
  process.stdout.write(`Test projects: ${plan.projects.join(', ') || 'none'}\n`)
}
if (values.plan || values['github-output']) process.exit(0)

const tasks = plan.tasks.filter(
  (task) =>
    !(task === 'format' && values['format-checked']) &&
    (!values.group || values.group === 'checks' || checkTasks[task].group === values.group)
)
const projects =
  values.group === 'platform' && plan.platform
    ? ['main', 'shared', 'system-speech']
    : plan.projects.filter((project) => {
        if (!values.group || values.group === 'tests') return true
        if (values.group === 'main') return ['main', 'preload'].includes(project)
        if (values.group === 'renderer') return project === 'renderer'
        if (values.group === 'packages') return !['main', 'preload', 'renderer'].includes(project)
        return false
      })
function run(args) {
  if (!process.env.npm_execpath) throw new Error('Execute validation through pnpm check')
  process.stdout.write(`\n> pnpm ${args.join(' ')}\n`)
  const executable = process.env.npm_execpath
  const isScript = /\.[cm]?js$/.test(executable)
  const result = spawnSync(isScript ? process.execPath : executable, isScript ? [executable, ...args] : args, {
    cwd: root,
    stdio: 'inherit'
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
if (tasks.some((task) => task.startsWith('types-')) || projects.length) {
  if (process.env.VALIDATION_WORKSPACE_PREPARED !== 'true') run(['run', 'postinstall'])
  if (tasks.some((task) => task.startsWith('types-'))) run(['--filter', '@cherrystudio/ai-sdk-provider', 'build'])
}
for (const task of tasks) run(checkTasks[task].args)
if (projects.length) {
  const vitest = [
    'exec',
    'vitest',
    'run',
    ...projects.flatMap((project) => ['--project', project]),
    ...(values.shard ? [`--shard=${values.shard}`] : [])
  ]
  if (values.group !== 'platform') run(vitest)
  else {
    const platform = { win32: 'windows', darwin: 'macos' }[process.platform]
    if (!platform) throw new Error('Native validation requires a Windows or macOS host')
    const files = execFileSync(
      'git',
      [
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        'src/main',
        'src/shared',
        'native/system-speech'
      ],
      { cwd: root, encoding: 'utf8' }
    )
      .split('\0')
      .filter((file) => /\.native\.(test|spec)\.tsx?$/.test(file) && existsSync(join(root, file)))
    if (!files.length) throw new Error('No native test files found')
    const reportDirectory = mkdtempSync(join(tmpdir(), 'cherry-native-platform-'))
    const report = join(reportDirectory, 'vitest.json')
    try {
      run([
        ...vitest,
        ...files,
        `--tags-filter=native/${platform}`,
        '--reporter=verbose',
        '--reporter=json',
        `--outputFile=${report}`
      ])
      const { testResults } = JSON.parse(readFileSync(report, 'utf8'))
      const required = ['workspaceStorage.native.test.ts']
      if (platform === 'windows') required.push('piPowerShell.native.test.ts', 'browserCookieKey.native.test.ts')
      for (const file of required) {
        if (
          !testResults.some(
            (suite) => basename(suite.name) === file && suite.assertionResults.some((test) => test.status === 'passed')
          )
        )
          throw new Error(`No tagged native test passed in ${file}`)
      }
    } finally {
      rmSync(reportDirectory, { recursive: true, force: true })
    }
    run(['--filter', '@cherrystudio/system-speech', 'build:native'])
    run(['--filter', '@cherrystudio/system-speech', `smoke:${platform}`])
    run([
      'exec',
      'vitest',
      'run',
      '--project',
      'sandbox',
      ...(platform === 'windows' ? ['packages/sandbox/tests/contracts/'] : [])
    ])
  }
}
