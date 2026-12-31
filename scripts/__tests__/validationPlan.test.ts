import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  changedFiles,
  createPlan,
  isLocalPrTestScope,
  isRendererTranslationValueOnly,
  selectedGroups,
  verifyResults
} from '../validation/plan.mjs'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('validation selection', () => {
  it('allows accompanying translations and docs only with renderer UI changes', () => {
    const ui = ['src/renderer/components/Panel.tsx', 'src/renderer/pages/panel.css', 'src/renderer/hooks/usePanel.ts']
    const accompanying = ['src/renderer/i18n/locales/en-us.json', '.changeset/panel.md', 'docs/panel.md']
    expect(isLocalPrTestScope([...ui, ...accompanying])).toBe(true)
    expect(isLocalPrTestScope(accompanying)).toBe(false)
    for (const path of [
      'src/shared/panel.ts',
      'src/main/panel.ts',
      'src/renderer/services/panel.ts',
      'packages/ui/panel.tsx',
      'vitest.config.ts',
      'unknown'
    ]) {
      expect(isLocalPrTestScope([...ui, path])).toBe(false)
    }
  })

  it.each([
    'docs/dev/contrib/development.md',
    'docs/dev/sources-index.json',
    'src/main/core/README.md',
    'packages/ui/README.md',
    'docs/website/content/pre-basic/settings/README.md',
    'docs/website/content/assets/screenshot.webp',
    'docs/website/locales.json',
    '.github/website-docs-sync-plan.json',
    '.agents/notes/proposed/process/plan.zh.md'
  ])('keeps ordinary documentation out of code tests: %s', (file) => {
    const plan = createPlan([file])
    expect(plan.tasks).toEqual(['format', 'docs'])
    expect(plan.projects).toEqual([])
  })
  it('preserves resource contracts for runtime Markdown and mixed changes', () => {
    const runtime = createPlan(['resources/skills/tool/SKILL.md'])
    expect(runtime.projects).toContain('scripts')
    expect(runtime.projects).toContain('main')
    const mixed = createPlan(['docs/dev/README.md', 'src/renderer/components/Thing.tsx'])
    expect(mixed.projects).toContain('renderer')
    expect(mixed.tasks).toContain('types-web')
    expect(mixed.projects).not.toContain('main')
  })
  it.each([
    'src/renderer/pages/translate/components/TranslateOutputPane.tsx',
    'src/renderer/pages/translate/components/__tests__/TranslateOutputPane.image.test.tsx',
    'src/renderer/utils/theme.ts',
    'src/renderer/assets/styles/tailwind.css'
  ])('runs UI theme contracts when their renderer input changes: %s', (file) => {
    const plan = createPlan([file])
    expect(plan.tasks).toContain('theme')
    expect(plan.projects).toEqual(['renderer'])
    expect(selectedGroups(plan).packages).toBe(false)
    expect(selectedGroups(plan).repository).toBe(true)
  })
  it.each([
    'src/renderer/i18n/locales/en-us.json',
    'tests/renderer.setup.ts',
    'tests/__mocks__/renderer/api.ts',
    'src/renderer/pages/translate/README.md'
  ])('does not add theme checks or UI tests for non-scanner inputs: %s', (file) => {
    const plan = createPlan([file])
    expect(plan.tasks).not.toContain('theme')
    expect(plan.projects).not.toContain('ui')
    expect(selectedGroups(plan).packages).toBe(false)
  })
  it.each([
    'src/renderer/assets/styles/markdown.css',
    'src/renderer/windows/databaseUpgrade/databaseUpgrade.css',
    'packages/ui/src/styles/theme.css',
    'src/renderer/assets/styles/__tests__/cssCompositorContract.test.ts'
  ])('selects the CSS compositor contract repository check when audited CSS or its contract changes: %s', (file) => {
    const plan = createPlan([file])
    expect(plan.tasks).toContain('css-compositor')
    expect(selectedGroups(plan).repository).toBe(true)
  })
  it.each(['src/renderer/pages/Chat.tsx', 'src/main/service.ts', 'packages/ui/src/components/primitives/button.tsx'])(
    'does not add css-compositor check for non-CSS changes: %s',
    (file) => {
      const plan = createPlan([file])
      expect(plan.tasks).not.toContain('css-compositor')
    }
  )
  it('keeps a complete translation pair out of code tests', () => {
    const plan = createPlan(['CONTRIBUTING.md', 'CONTRIBUTING.zh.md', 'CONTRIBUTING.i18n.yaml'])
    expect(plan.tasks).toEqual(['format', 'docs'])
    expect(plan.projects).toEqual([])
  })
  it('keeps the generated documentation index out of a documentation-only PR test plan', () => {
    const plan = createPlan(['docs/dev/README.md', 'docs/dev/references/chat/README.md', 'docs/dev/sources-index.json'])
    expect(plan.tasks).toEqual(['format', 'docs'])
    expect(plan.projects).toEqual([])
    expect(selectedGroups(plan).platform).toBe(false)
  })
  it.each([
    ['packages/aiCore/src/core/context/prompts.ts', 'aiCore'],
    ['packages/ai-sdk-provider/src/model.ts', 'ai-sdk-provider'],
    ['packages/web-search/src/providers/tavily.ts', 'web-search']
  ])('keeps Linux consumer coverage without native platform jobs for portable source %s', (file, project) => {
    const plan = createPlan([file])
    expect(plan.projects).toEqual(expect.arrayContaining([project, 'main', 'preload', 'renderer']))
    expect(selectedGroups(plan)).toMatchObject({ main: true, renderer: true, packages: true, platform: false })
    expect(() => verifyResults(plan, { platform: 'skipped' }, ['platform'])).not.toThrow()
  })
  it.each([
    'src/main/services/file/FileService.ts',
    'src/shared/utils/file/path.ts',
    'native/system-speech/src/SystemSpeechNativeClient.ts',
    'packages/provider-registry/src/registry-loader.ts',
    'packages/remote-transport/src/socket.ts',
    'packages/agent-runtime/src/contracts.ts',
    'packages/aiCore/package.json',
    'packages/web-search/tsup.config.ts',
    'packages/web-search/src/bridge.node',
    'pnpm-lock.yaml',
    'tests/new.setup.ts',
    'docs/dev/new-index.json'
  ])('retains platform coverage for native, infrastructure and unclassified input %s', (file) => {
    const plan = createPlan(['packages/web-search/src/providers/tavily.ts', file])
    expect(selectedGroups(plan).platform).toBe(true)
    expect(() => verifyResults(plan, { platform: 'skipped' }, ['platform'])).toThrow('platform: expected success')
  })
  it('retains platform coverage for scheduled and manual full validation of portable changes', () => {
    const plan = createPlan(['packages/web-search/src/providers/tavily.ts'], 'Explicit full validation')
    expect(selectedGroups(plan).platform).toBe(true)
  })
  it.each([
    [
      'packages/agent-runtime/src/contracts.ts',
      ['agent-runtime', 'agent-runtime-pi-durable', 'agent-runtime-acp', 'agent-runtime-claude-code', 'main']
    ],
    ['packages/agent-runtime-pi-durable/src/runtime.ts', ['agent-runtime-pi-durable', 'main']],
    ['packages/agent-runtime-claude-code/src/runtime.ts', ['agent-runtime-claude-code']],
    ['packages/ai-sdk-provider/src/model.ts', ['ai-sdk-provider', 'aiCore', 'main', 'renderer']],
    ['packages/remote-protocol/src/agent.ts', ['remote-protocol', 'remote-transport', 'main', 'renderer']],
    ['packages/remote-transport/src/socket.ts', ['remote-transport', 'main', 'renderer']],
    ['native/system-speech/src/SystemSpeechNativeClient.ts', ['system-speech', 'main', 'preload']],
    ['packages/sandbox/src/host/SandboxManager.ts', ['sandbox', 'main', 'preload']],
    ['packages/ui/src/button.tsx', ['ui', 'file-preview', 'renderer']],
    ['packages/file-preview/src/Preview.tsx', ['file-preview', 'renderer']],
    ['packages/web-search/src/providers/tavily.ts', ['web-search', 'shared', 'main', 'preload', 'renderer']],
    ['packages/provider-registry/src/index.ts', ['provider-registry', 'shared', 'main', 'renderer']],
    ['src/preload/types.d.ts', ['preload', 'main', 'renderer']],
    ['src/shared/types/agent.ts', ['main', 'renderer', 'scripts']]
  ])('includes own and consumer tests for %s', (file, projects) => {
    expect(createPlan([file]).projects).toEqual(expect.arrayContaining(projects))
  })
  it('checks behavior rules with their native adapter and desktop consumers', () => {
    const plan = createPlan(['packages/agent-runtime-pi-durable/src/behavior/core/facts.ts'])
    expect(plan.projects).toEqual(expect.arrayContaining(['main', 'agent-runtime-pi-durable']))
    expect(plan.tasks).toEqual(expect.arrayContaining(['types-node', 'types-agent-runtime-pi-durable']))
  })
  it('checks the ACP adapter independently and includes it when common contracts change', () => {
    const plan = createPlan(['packages/agent-runtime-acp/src/runtime.ts'])
    expect(plan.projects).toEqual(expect.arrayContaining(['agent-runtime-acp', 'agent-runtime-pi-acp', 'main']))
    expect(plan.tasks).toContain('types-agent-runtime-acp')
    expect(createPlan(['packages/agent-runtime/src/contracts.ts']).tasks).toContain('types-agent-runtime-acp')
  })
  it('selects the portable web search typecheck alongside its Desktop consumers', () => {
    const plan = createPlan(['packages/web-search/src/providers/tavily.ts'])
    expect(plan.tasks).toEqual(expect.arrayContaining(['types-web-search', 'types-node', 'types-web']))
    expect(selectedGroups(plan).packages).toBe(true)
  })
  it('keeps sandbox typechecks and platform tests in the merged validation pipeline', () => {
    for (const file of ['packages/sandbox/src/host/SandboxManager.ts', 'pnpm-lock.yaml']) {
      const plan = createPlan([file])
      expect(plan.tasks).toContain('types-sandbox')
      expect(plan.projects).toContain('sandbox')
      expect(selectedGroups(plan).packages).toBe(true)
      expect(selectedGroups(plan).platform).toBe(true)
    }
  })
  it('typechecks system speech and its Main consumers without selecting unrelated Renderer tests', () => {
    const plan = createPlan(['native/system-speech/src/SystemSpeechNativeClient.ts'])
    expect(plan.tasks).toContain('types-system-speech')
    expect(plan.tasks).toContain('types-node')
    expect(plan.projects).not.toContain('renderer')
    expect(selectedGroups(plan).platform).toBe(true)
  })
  it.each(['pnpm-lock.yaml', 'src/shared/types/voice.ts'])(
    'keeps system speech tests and typechecks in shared or full validation: %s',
    (file) => {
      const plan = createPlan([file])
      expect(plan.projects).toContain('system-speech')
      expect(plan.tasks).toContain('types-system-speech')
    }
  )
  it('checks portable previews after their browser setup changes without depending on the desktop setup', () => {
    expect(createPlan(['tests/file-preview.setup.ts']).projects).toContain('file-preview')
    expect(createPlan(['tests/renderer.setup.ts']).projects).not.toContain('file-preview')
  })
  it.each([
    'pnpm-lock.yaml',
    '.node-version',
    '.github/workflows/release.i18n.yaml',
    'tests/new.setup.ts',
    'packages/new-package/src/index.ts',
    'scripts/validation/plan.mjs'
  ])('falls back to full validation for infrastructure or unclassified inputs: %s', (file) => {
    expect(createPlan([file]).projects).toContain('main')
    expect(createPlan([file]).projects).toContain('renderer')
    expect(createPlan([file]).tasks).toContain('types-e2e')
    expect(createPlan([file]).tasks).toContain('theme')
  })
  it.each([
    'backport-release-fixes',
    'auto-release-build',
    'post-release',
    'prepare-release',
    'preview-release',
    'release'
  ])('runs script contracts for release-workflow-only changes: %s', (name) => {
    expect(createPlan([`.github/workflows/${name}.yml`]).projects).toContain('scripts')
  })
  it('checks translation references after source changes and migration integrity after schema changes', () => {
    expect(createPlan(['src/renderer/pages/Chat.tsx']).tasks).toContain('i18n-unused')
    expect(createPlan(['src/main/data/db/schemas/messages.ts']).tasks).toContain('migrations')
    expect(createPlan(['migrations/sqlite-drizzle/0001.sql']).projects).toContain('main')
    expect(createPlan(['.agents/skills/example/SKILL.md']).tasks).toContain('skills')
  })
  it.each([
    ['src/main/ai/localModel/runtime/__tests__/inferenceEntryTts.test.ts', ['i18n-unused']],
    ['src/main/service.test.ts', ['i18n-catalog', 'i18n-unused']],
    ['src/main/service.spec.ts', ['i18n-catalog', 'i18n-unused', 'i18n-hardcoded']],
    ['src/renderer/pages/Chat.test.tsx', ['i18n-unused']],
    ['src/renderer/pages/Chat.spec.tsx', ['i18n-unused', 'i18n-hardcoded']],
    ['packages/file-preview/src/__tests__/fixtures.ts', ['i18n-unused']],
    ['src/main/__tests__/helpers.ts', ['i18n-unused']],
    ['src/main/utils/testHelpers.ts', ['i18n-catalog', 'i18n-unused', 'i18n-hardcoded']],
    ['tests/helpers/runtime.ts', ['i18n-catalog', 'i18n-unused', 'i18n-hardcoded']]
  ])('keeps every i18n scanner that can read %s', (file, tasks) => {
    const plan = createPlan([file])
    expect(plan.tasks.filter((task: string) => task.startsWith('i18n-'))).toEqual(tasks)
    expect(plan.tasks).toContain('lint')
    expect(plan.tasks.some((task: string) => task.startsWith('types-'))).toBe(true)
    expect(plan.projects.length).toBeGreaterThan(0)
    expect(() => verifyResults(plan, { i18n: 'skipped' }, ['i18n'])).toThrow('i18n: expected success')
  })
  it('keeps explicit full validation complete even when every changed file is a test', () => {
    expect(createPlan(['src/main/__tests__/service.test.ts'], 'Explicit full validation').tasks).toEqual(
      expect.arrayContaining(['i18n-catalog', 'i18n-unused', 'i18n-hardcoded'])
    )
  })
  it.each([
    'src/main/service.ts',
    'src/renderer/i18n/locales/en-us.json',
    'src/main/i18n/locales/en-us.json',
    'packages/file-preview/src/locales/en-us.json',
    'scripts/i18n-check-unused.ts',
    'scripts/i18n-check-hardcoded-strings.ts',
    'scripts/i18n-check-values.ts',
    'scripts/i18n-main-keys.ts',
    'scripts/i18n-glossary.json',
    'i18next.config.ts',
    'tsconfig.node.json',
    'scripts/validation/plan.mjs',
    'tests/new.config.ts'
  ])('retains full i18n checks for mixed tests and scanner/runtime input %s', (file) => {
    const plan = createPlan(['src/main/__tests__/service.test.ts', file])
    expect(plan.tasks).toEqual(expect.arrayContaining(['i18n-catalog', 'i18n-unused', 'i18n-hardcoded']))
    expect(selectedGroups(plan).i18n).toBe(true)
    expect(() => verifyResults(plan, { i18n: 'skipped' }, ['i18n'])).toThrow('i18n: expected success')
  })
  it('rejects missing, failed, cancelled or unexpectedly skipped planned jobs', () => {
    const plan = createPlan(['src/main/service.ts'])
    const results = Object.fromEntries(
      Object.entries(selectedGroups(plan)).map(([key, required]) => [key, required ? 'success' : 'skipped'])
    )
    expect(() => verifyResults(plan, results)).not.toThrow()
    for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
      expect(() => verifyResults(plan, { ...results, main: result })).toThrow('main: expected success')
    }
    expect(() =>
      verifyResults(createPlan([]), Object.fromEntries(Object.keys(results).map((key) => [key, 'skipped'])))
    ).not.toThrow()
  })
})

describe('working tree changes', () => {
  it('includes the whole branch, both sides of renames, staged edits, unstaged edits and new files', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-validation-'))
    directories.push(cwd)
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    const write = (file: string, text: string) => writeFileSync(join(cwd, file), text)
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    write('old.ts', 'export const a = 1')
    write('edit.ts', 'export const a = 1')
    write('staged.ts', 'export const a = 1')
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    git('mv', 'old.ts', 'new.ts')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'rename')
    mkdirSync(join(cwd, 'docs'))
    write('docs/readme.md', 'docs')
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'docs')
    write('staged.ts', 'export const a = 2')
    git('add', 'staged.ts')
    write('staged.ts', 'export const a = 1')
    write('edit.ts', 'export const a = 3')
    write('untracked.ts', 'new')
    expect(changedFiles(cwd, base).sort()).toEqual([
      'docs/readme.md',
      'edit.ts',
      'new.ts',
      'old.ts',
      'staged.ts',
      'untracked.ts'
    ])
    expect(changedFiles(cwd, base, 'HEAD', false).sort()).toEqual(['docs/readme.md', 'new.ts', 'old.ts'])
    expect(() => changedFiles(cwd, 'missing-base')).toThrow()
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'local edits')
    const localHead = git('rev-parse', 'HEAD')
    git('checkout', '-qb', 'upstream', base)
    write('upstream-only.ts', 'unrelated change')
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'upstream edits')
    expect(changedFiles(cwd, 'upstream', localHead, true)).not.toContain('upstream-only.ts')
  })
})

describe('renderer locale fast-path preview', () => {
  it.each([
    ['existing text values', '{"common.copy":"$t(common.title) <strong>Copy {{count}} files</strong>"}', false, true],
    ['changed interpolation', '{"common.copy":"<strong>Copy {{total}}</strong> $t(common.title)"}', false, false],
    ['removed markup', '{"common.copy":"Copy {{count}} $t(common.title)"}', false, false],
    ['changed nested reference', '{"common.copy":"<strong>Copy {{count}}</strong> $t(common.paste)"}', false, false],
    [
      'new key',
      '{"common.copy":"<strong>Copy {{count}}</strong> $t(common.title)","common.paste":"Paste"}',
      false,
      false
    ],
    ['deleted key', '{}', false, false],
    ['non-string value', '{"common.copy":1}', false, false],
    ['malformed catalog', '{', false, false],
    ['removed catalog', null, false, false],
    ['code and locale mixture', '{"common.copy":"<strong>Copy text {{count}}</strong> $t(common.title)"}', true, false],
    ['formatting only', '{ "common.copy": "<strong>Copy {{count}}</strong> $t(common.title)" }', false, false]
  ] as const)('classifies %s using the committed first-parent diff', (_label, locale, withCode, expected) => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-validation-locale-'))
    directories.push(cwd)
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
    const folder = join(cwd, 'src/renderer/i18n/locales')
    const catalog = join(folder, 'en-us.json')
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    mkdirSync(folder, { recursive: true })
    writeFileSync(catalog, '{"common.copy":"<strong>Copy {{count}}</strong> $t(common.title)"}')
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
    if (locale === null) rmSync(catalog)
    else writeFileSync(catalog, locale)
    if (withCode) writeFileSync(join(cwd, 'src/renderer/new.ts'), 'export {}')
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'change')
    expect(isRendererTranslationValueOnly(cwd, 'HEAD^1', 'HEAD')).toBe(expected)
    expect(isRendererTranslationValueOnly(cwd, 'HEAD', 'HEAD')).toBe(false)
  })
})

// A docs-only plan must never start compilers, native rebuilds, lint fixes, or tests.
describe('validation execution', () => {
  it.each(['win32', 'darwin'])('routes sandbox platform coverage on %s without Tier 3 setup', (platform) => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-validation-sandbox-'))
    directories.push(cwd)
    const log = join(cwd, 'commands.jsonl')
    const pnpm = join(cwd, 'pnpm.cjs')
    writeFileSync(
      pnpm,
      `const fs = require('node:fs')
       const args = process.argv.slice(2)
       fs.appendFileSync(process.env.COMMAND_LOG, JSON.stringify(args) + '\\n')
       const output = args.find((arg) => arg.startsWith('--outputFile='))
       if (output) {
         const testResults = ['workspaceStorage.native.test.ts', 'piPowerShell.native.test.ts', 'browserCookieKey.native.test.ts'].map((name) => ({
           name, assertionResults: [{ status: 'passed' }]
         }))
         fs.writeFileSync(output.slice('--outputFile='.length), JSON.stringify({ testResults }))
       }`
    )
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `Object.defineProperty(process, 'platform', { value: '${platform}' }); await import('./scripts/validation/run.mjs')`,
        '--',
        '--group',
        'platform'
      ],
      {
        env: {
          ...process.env,
          npm_execpath: pnpm,
          COMMAND_LOG: log,
          TEMP: cwd,
          VALIDATION_PLAN: JSON.stringify(createPlan(['packages/sandbox/src/host/SandboxManager.ts']))
        },
        encoding: 'utf8'
      }
    )
    expect(result.status, result.stderr).toBe(0)
    const commands: string[][] = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const vitest = commands.filter((command) => command[0] === 'exec' && command[1] === 'vitest')
    const host = platform === 'win32' ? 'windows' : 'macos'
    expect(vitest[0]).toContain(`--tags-filter=native/${host}`)
    expect(vitest[0]).toContain('src/main/features/browser/__tests__/browserCookieKey.native.test.ts')
    expect(vitest[0].some((argument) => argument.startsWith('packages/sandbox/'))).toBe(false)
    expect(vitest[1]).toEqual([
      'exec',
      'vitest',
      'run',
      '--project',
      'sandbox',
      ...(platform === 'win32' ? ['packages/sandbox/tests/contracts/'] : [])
    ])
  })

  it('does not prepare dependencies or run native tests for an unselected platform group', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-validation-portable-'))
    directories.push(cwd)
    const log = join(cwd, 'commands.jsonl')
    const pnpm = join(cwd, 'pnpm.cjs')
    writeFileSync(log, '')
    writeFileSync(
      pnpm,
      `require('node:fs').appendFileSync(process.env.COMMAND_LOG, JSON.stringify(process.argv.slice(2)) + '\\n')`
    )
    const result = spawnSync(process.execPath, ['scripts/validation/run.mjs', '--group', 'platform'], {
      env: {
        ...process.env,
        npm_execpath: pnpm,
        COMMAND_LOG: log,
        VALIDATION_PLAN: JSON.stringify(createPlan(['packages/web-search/src/providers/tavily.ts']))
      },
      encoding: 'utf8'
    })
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(log, 'utf8')).toBe('')
  })

  it.each([0, 7])('runs the theme check in the repository group and propagates exit %s', (exitCode) => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-validation-theme-'))
    directories.push(cwd)
    const log = join(cwd, 'commands.jsonl')
    const pnpm = join(cwd, 'pnpm.cjs')
    writeFileSync(
      pnpm,
      `require('node:fs').appendFileSync(process.env.COMMAND_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
       if (process.argv.includes('theme:check')) process.exit(Number(process.env.THEME_EXIT))`
    )
    const result = spawnSync(process.execPath, ['scripts/validation/run.mjs', '--group', 'repository'], {
      env: {
        ...process.env,
        npm_execpath: pnpm,
        COMMAND_LOG: log,
        THEME_EXIT: String(exitCode),
        VALIDATION_PLAN: JSON.stringify(createPlan(['src/renderer/components/Thing.tsx']))
      },
      encoding: 'utf8'
    })
    expect(result.status, result.stderr).toBe(exitCode)
    const commands: string[][] = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(commands).toContainEqual(['--filter', '@cherrystudio/ui', 'theme:check'])
    expect(commands).not.toContainEqual(['run', 'postinstall'])
    expect(commands.some((command) => command.includes('vitest'))).toBe(false)
  })

  it.each(['types', 'main', 'packages'].flatMap((group) => ['', 'true'].map((prepared) => [group, prepared])))(
    'preserves complete %s validation with prepared workspace state %s',
    (group, prepared) => {
      const cwd = mkdtempSync(join(tmpdir(), 'cherry-validation-speech-'))
      directories.push(cwd)
      const log = join(cwd, 'commands.jsonl')
      const pnpm = join(cwd, 'pnpm.cjs')
      writeFileSync(
        pnpm,
        `require('node:fs').appendFileSync(process.env.COMMAND_LOG, JSON.stringify(process.argv.slice(2)) + '\\n')`
      )
      const result = spawnSync(process.execPath, ['scripts/validation/run.mjs', '--group', group], {
        env: {
          ...process.env,
          npm_execpath: pnpm,
          COMMAND_LOG: log,
          VALIDATION_WORKSPACE_PREPARED: prepared,
          VALIDATION_PLAN: JSON.stringify(createPlan(['native/system-speech/src/SystemSpeechNativeClient.ts']))
        },
        encoding: 'utf8'
      })
      expect(result.status, result.stderr).toBe(0)
      const commands: string[][] = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      if (prepared === 'true') expect(commands).not.toContainEqual(['run', 'postinstall'])
      else expect(commands[0]).toEqual(['run', 'postinstall'])
      if (group === 'types') {
        expect(commands).toContainEqual(['--filter', '@cherrystudio/system-speech', 'typecheck'])
      } else {
        const test = commands.find((command) => command[0] === 'exec' && command[1] === 'vitest')!
        if (group !== 'main') expect(test).toContain('system-speech')
        if (group === 'main')
          expect(test).toEqual(['exec', 'vitest', 'run', '--project', 'main', '--project', 'preload'])
      }
    }
  )

  it('executes only planned read-only tasks and propagates command failures', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cherry-validation-run-'))
    directories.push(cwd)
    const log = join(cwd, 'commands.jsonl')
    const pnpm = join(cwd, 'pnpm.cjs')
    writeFileSync(
      pnpm,
      `require('node:fs').appendFileSync(process.env.COMMAND_LOG, JSON.stringify(process.argv.slice(2)) + '\\n'); process.exit(Number(process.env.COMMAND_EXIT || 0))`
    )
    const env = {
      ...process.env,
      npm_execpath: pnpm,
      COMMAND_LOG: log,
      VALIDATION_PLAN: JSON.stringify(createPlan(['docs/dev/contrib/development.md']))
    }
    const invoke = (...args: string[]) =>
      spawnSync(process.execPath, ['scripts/validation/run.mjs', ...args], { env, encoding: 'utf8' })
    expect(invoke().status).toBe(0)
    expect(
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    ).toEqual([['format:check'], ['docs:check']])
    const before = readFileSync(log, 'utf8')
    expect(invoke('--plan').status).toBe(0)
    expect(invoke('--group', 'lint').status).toBe(0)
    expect(readFileSync(log, 'utf8')).toBe(before)
    expect(invoke('--group', 'unknown').status).not.toBe(0)
    expect(
      spawnSync(process.execPath, ['scripts/validation/run.mjs'], { env: { ...env, COMMAND_EXIT: '7' } }).status
    ).toBe(7)
  })
})
