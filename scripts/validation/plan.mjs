import { execFileSync } from 'node:child_process'

import { translationMarkerMismatch } from './translationMarkers.mjs'

const acpAdapters = [
  'amp',
  'antigravity',
  'cline',
  'codebuddy',
  'copilot',
  'deepseek-harness',
  'factory',
  'glm',
  'goose',
  'grok',
  'hermes',
  'kimi',
  'kiro',
  'minimax',
  'omp',
  'openclaw',
  'opencode',
  'poolside',
  'qoder',
  'qwen',
  'snow',
  'trae',
  'vibe',
  'zcode'
].map((name) => 'agent-runtime-' + name + '-acp')

export const testProjects = [
  'main',
  'preload',
  'renderer',
  'aiCore',
  'ui',
  'file-preview',
  'shared',
  'provider-registry',
  'web-search',
  'model-runtime',
  'scripts',
  'agent-runtime',
  'agent-runtime-pi',
  'agent-runtime-pi-acp',
  'agent-runtime-pi-durable',
  'agent-runtime-acp',
  'agent-runtime-codex',
  'agent-runtime-cursor',
  'agent-runtime-claude-code',
  'ai-sdk-provider',
  'cherry-avatar',
  'remote-protocol',
  'remote-transport',
  'gen-ui-protocol',
  'system-speech',
  'sandbox',
  'protocol',
  'plugin-sdk',
  'plugins',
  'docs-content-mapper'
]

export const checkTasks = {
  format: { group: 'repository', args: ['format:check'] },
  docs: { group: 'repository', args: ['docs:check'] },
  skills: { group: 'repository', args: ['skills:check'] },
  knowledge: { group: 'repository', args: ['build:builtin-knowledge:check'] },
  migrations: { group: 'repository', args: ['db:migrations:check'] },
  'model-runtime-boundaries': {
    group: 'repository',
    args: ['--filter', '@cherrystudio/model-runtime', 'check:boundaries']
  },
  'model-runtime-migration': {
    group: 'repository',
    args: ['--filter', '@cherrystudio/model-runtime', 'check:migration']
  },
  theme: { group: 'repository', args: ['--filter', '@cherrystudio/ui', 'theme:check'] },
  'css-compositor': {
    group: 'repository',
    args: [
      'exec',
      'vitest',
      'run',
      '--project',
      'renderer',
      'src/renderer/assets/styles/__tests__/cssCompositorContract.test.ts'
    ]
  },
  lint: { group: 'lint', args: ['lint'] },
  'types-sandbox': { group: 'types', args: ['--filter', '@cherrystudio/sandbox', 'typecheck'] },
  'types-node': { group: 'types', args: ['typecheck:node'] },
  'types-web': { group: 'types', args: ['typecheck:web'] },
  'types-aicore': { group: 'types', args: ['--filter', '@cherrystudio/ai-core', 'typecheck'] },
  'types-e2e': { group: 'types', args: ['typecheck:e2e'] },
  'types-agent-runtime-codex': { group: 'types', args: ['--filter', '@cherrystudio/agent-runtime-codex', 'typecheck'] },
  'types-agent-runtime-cursor': {
    group: 'types',
    args: ['--filter', '@cherrystudio/agent-runtime-cursor', 'typecheck']
  },
  ...Object.fromEntries(
    acpAdapters.map((name) => [
      'types-' + name,
      {
        group: 'types',
        args: ['--filter', '@cherrystudio/' + name, 'typecheck']
      }
    ])
  ),
  'types-agent-runtime-pi': { group: 'types', args: ['--filter', '@cherrystudio/agent-runtime-pi', 'typecheck'] },
  'types-agent-runtime-pi-acp': {
    group: 'types',
    args: ['--filter', '@cherrystudio/agent-runtime-pi-acp', 'typecheck']
  },
  'types-agent-runtime-pi-durable': {
    group: 'types',
    args: ['--filter', '@cherrystudio/agent-runtime-pi-durable', 'typecheck']
  },
  'types-agent-runtime-acp': { group: 'types', args: ['--filter', '@cherrystudio/agent-runtime-acp', 'typecheck'] },
  'types-agent-runtime': { group: 'types', args: ['--filter', '@cherrystudio/agent-runtime', 'typecheck'] },
  'types-agent-runtime-claude-code': {
    group: 'types',
    args: ['--filter', '@cherrystudio/agent-runtime-claude-code', 'typecheck']
  },
  'types-remote-protocol': { group: 'types', args: ['--filter', '@cherrystudio/remote-protocol', 'typecheck'] },
  'types-remote-transport': { group: 'types', args: ['--filter', '@cherrystudio/remote-transport', 'typecheck'] },
  'types-gen-ui-protocol': { group: 'types', args: ['--filter', '@cherrystudio/gen-ui-protocol', 'typecheck'] },
  'types-system-speech': { group: 'types', args: ['--filter', '@cherrystudio/system-speech', 'typecheck'] },
  'types-web-search': { group: 'types', args: ['--filter', '@cherrystudio/web-search', 'typecheck'] },
  'types-model-runtime': { group: 'types', args: ['--filter', '@cherrystudio/model-runtime', 'typecheck'] },
  'types-file-preview': { group: 'types', args: ['--filter', '@cherrystudio/file-preview', 'typecheck'] },
  'types-cherry-avatar': { group: 'types', args: ['--filter', '@cherrystudio/cherry-avatar', 'typecheck'] },
  'types-protocol': { group: 'types', args: ['--filter', '@cherrystudio/protocol', 'typecheck'] },
  'types-plugin-sdk': { group: 'types', args: ['--filter', '@cherrystudio/plugin-sdk', 'typecheck'] },
  'types-plugin-vcs': { group: 'types', args: ['--filter', '@cherrystudio/plugin-vcs', 'typecheck'] },
  'types-plugin-github': { group: 'types', args: ['--filter', '@cherrystudio/plugin-github', 'typecheck'] },
  'types-docs-content-mapper': { group: 'types', args: ['--filter', '@cherrystudio/docs-content-mapper', 'typecheck'] },
  'i18n-catalog': { group: 'i18n', args: ['i18n:check'] },
  'i18n-unused': { group: 'i18n', args: ['i18n:unused:check'] },
  'i18n-hardcoded': { group: 'i18n', args: ['i18n:hardcoded:strict'] }
}

const consumers = {
  main: ['main', 'preload'],
  renderer: ['renderer'],
  shared: testProjects,
  aiCore: ['aiCore', 'main', 'preload', 'renderer'],
  'agent-runtime': [
    'agent-runtime',
    'agent-runtime-pi',
    'agent-runtime-pi-acp',
    'agent-runtime-pi-durable',
    'agent-runtime-acp',
    'agent-runtime-claude-code',
    'main'
  ],
  'agent-runtime-pi-durable': ['agent-runtime-pi-durable', 'main'],
  'agent-runtime-acp': ['agent-runtime-acp', 'agent-runtime-pi-acp', 'main'],
  'agent-runtime-pi': ['agent-runtime-pi'],
  'agent-runtime-pi-acp': ['agent-runtime-pi-acp', 'main'],
  ...Object.fromEntries(acpAdapters.map((name) => [name, ['main', 'renderer', 'shared']])),
  'agent-runtime-codex': ['agent-runtime-codex', 'shared', 'renderer', 'main'],
  'agent-runtime-cursor': ['agent-runtime-cursor', 'main'],
  'agent-runtime-claude-code': ['agent-runtime-claude-code'],
  'ai-sdk-provider': ['ai-sdk-provider', 'aiCore', 'main', 'preload', 'renderer'],
  'cherry-avatar': ['cherry-avatar', 'shared', 'main', 'renderer'],
  ui: ['ui', 'file-preview', 'renderer'],
  'file-preview': ['file-preview', 'renderer'],
  'provider-registry': ['provider-registry', 'shared', 'scripts', 'main', 'preload', 'renderer'],
  'web-search': ['web-search', 'shared', 'main', 'preload', 'renderer'],
  'model-runtime': ['model-runtime', 'aiCore', 'main', 'preload'],
  'extension-table-plus': ['renderer'],
  'remote-protocol': ['remote-protocol', 'remote-transport', 'shared', 'scripts', 'main', 'preload', 'renderer'],
  'remote-transport': ['remote-transport', 'main', 'preload', 'renderer'],
  'gen-ui-protocol': ['gen-ui-protocol', 'ui', 'file-preview', 'renderer'],
  'system-speech': ['system-speech', 'main', 'preload'],
  sandbox: ['sandbox', 'main', 'preload'],
  protocol: ['protocol', 'plugin-sdk', 'plugins', 'main', 'renderer'],
  'plugin-sdk': ['plugin-sdk', 'plugins', 'main', 'renderer'],
  plugins: ['plugins'],
  'docs-content-mapper': ['docs-content-mapper', 'scripts'],
  scripts: ['scripts']
}

function scopeFor(file) {
  if (file.startsWith('resources/')) return 'all'
  if (file.startsWith('docs/website/')) return 'docs'
  if (
    file === 'docs/dev/sources-index.json' ||
    file === 'docs/dev/doc-budgets.json' ||
    file === '.github/website-docs-sync-plan.json'
  )
    return 'docs'
  if (file === '.agents/notes/archived/manifest.json') return 'docs'
  if (
    file === 'CONTRIBUTING.i18n.yaml' ||
    ((file.startsWith('docs/') || file.startsWith('.agents/notes/')) && file.endsWith('.i18n.yaml'))
  )
    return 'docs'
  if (
    (file.startsWith('docs/') || file.startsWith('.agents/notes/') || file.startsWith('.changeset/')) &&
    file.endsWith('.md')
  )
    return 'docs'
  if (/^(?:[^/]+\.md|(?:src|packages|scripts)\/.*\/README(?:\.[\w-]+)?\.md)$/.test(file)) return 'docs'
  if (file.startsWith('.agents/skills/') || file.startsWith('.claude/skills/')) return 'skills'
  if (file.startsWith('src/preload/')) return 'preload'
  if (file.startsWith('migrations/')) return 'main'
  if (file.startsWith('tests/e2e/') || /^playwright.*\.config\.ts$/.test(file)) return 'e2e'
  if (file === 'tests/file-preview.setup.ts') return 'file-preview'
  if (
    file.startsWith('tests/helpers/') ||
    file.startsWith('tests/__mocks__/main/') ||
    file === 'tests/main.setup.ts' ||
    file === 'tests/__mocks__/MainLoggerService.ts'
  )
    return 'main'
  if (
    file.startsWith('tests/__mocks__/renderer/') ||
    [
      'tests/renderer.setup.ts',
      'tests/__mocks__/RendererLoggerService.ts',
      'tests/__mocks__/requestAnimationFrame.ts'
    ].includes(file)
  )
    return 'renderer'
  if (file.startsWith('scripts/validation/') || file.startsWith('.github/')) return 'all'
  if (file.startsWith('scripts/')) return 'scripts'
  if (file.startsWith('plugins/')) return 'plugins'
  const process = /^src\/(main|renderer|shared)\//.exec(file)?.[1]
  if (process) return process
  if (file.startsWith('native/system-speech/')) return 'system-speech'
  const pkg = /^packages\/([^/]+)\//.exec(file)?.[1]
  return pkg && consumers[pkg] ? pkg : 'all'
}

export function createPlan(files, fullReason) {
  const reasons = {}
  const projects = new Set()
  let platform = false
  const add = (task, reason) => {
    const entries = (reasons[task] ??= [])
    if (entries.length < 3 && !entries.includes(reason)) entries.push(reason)
  }
  const full = (reason) => {
    platform = true
    for (const task of Object.keys(checkTasks)) add(task, reason)
    for (const project of testProjects) projects.add(project)
  }
  if (fullReason) full(fullReason)
  for (const file of [...new Set(files)].sort()) {
    const scope = scopeFor(file)
    add('format', file)
    add('docs', file)
    if (scope === 'docs') continue
    if (scope === 'skills') {
      add('skills', file)
      continue
    }
    if (scope === 'all') {
      full(`Conservative fallback: ${file}`)
      continue
    }
    add('lint', file)
    if (scope === 'e2e') {
      add('types-e2e', file)
      continue
    }
    add('knowledge', file)
    if (file.startsWith('src/renderer/') && /\.(?:tsx?|css)$/.test(file)) add('theme', file)
    if (
      ((file.startsWith('src/renderer/') || file.startsWith('packages/ui/src/')) && file.endsWith('.css')) ||
      file === 'src/renderer/assets/styles/__tests__/cssCompositorContract.test.ts'
    ) {
      add('css-compositor', file)
    }
    const affected = scope === 'preload' ? ['main', 'preload', 'renderer'] : consumers[scope]
    if (
      affected.includes('main') &&
      !/^packages\/(?:aiCore|ai-sdk-provider|model-runtime|web-search)\/src\/.*\.tsx?$/.test(file)
    )
      platform = true
    for (const project of affected) projects.add(project)
    if (affected.some((project) => ['main', 'shared', 'scripts', 'provider-registry'].includes(project)))
      add('types-node', file)
    if (affected.includes('renderer')) add('types-web', file)
    if (affected.includes('aiCore')) add('types-aicore', file)
    if (affected.includes('agent-runtime-pi-durable')) add('types-agent-runtime-pi-durable', file)
    if (affected.includes('agent-runtime-claude-code')) add('types-agent-runtime-claude-code', file)
    if (scope === 'agent-runtime-codex') add('types-agent-runtime-codex', file)
    if (scope === 'agent-runtime-cursor') add('types-agent-runtime-cursor', file)
    for (const adapter of acpAdapters) {
      if (scope === adapter || affected.includes('agent-runtime-acp')) add('types-' + adapter, file)
    }
    if (affected.includes('agent-runtime-pi')) add('types-agent-runtime-pi', file)
    if (affected.includes('agent-runtime-pi-acp')) add('types-agent-runtime-pi-acp', file)
    if (affected.includes('agent-runtime-acp')) add('types-agent-runtime-acp', file)
    if (affected.includes('agent-runtime')) add('types-agent-runtime', file)
    if (affected.includes('remote-protocol')) add('types-remote-protocol', file)
    if (affected.includes('remote-transport')) add('types-remote-transport', file)
    if (affected.includes('gen-ui-protocol')) add('types-gen-ui-protocol', file)
    if (affected.includes('sandbox')) add('types-sandbox', file)
    if (affected.includes('system-speech')) add('types-system-speech', file)
    if (affected.includes('web-search')) add('types-web-search', file)
    if (affected.includes('model-runtime')) {
      add('model-runtime-boundaries', file)
      add('model-runtime-migration', file)
      add('types-model-runtime', file)
    }
    if (affected.includes('file-preview')) add('types-file-preview', file)
    if (affected.includes('cherry-avatar')) add('types-cherry-avatar', file)
    if (affected.includes('protocol')) add('types-protocol', file)
    if (affected.includes('plugin-sdk')) add('types-plugin-sdk', file)
    if (affected.includes('docs-content-mapper')) add('types-docs-content-mapper', file)
    if (affected.includes('plugins')) {
      add('types-plugin-vcs', file)
      add('types-plugin-github', file)
      add('types-node', file)
      add('types-web', file)
    }
    if (scope === 'main' || scope === 'shared') add('migrations', file)
    const inTestDirectory = file.split('/').includes('__tests__')
    const testFile = inTestDirectory || /\.(?:test|spec)\.tsx?$/.test(file)
    if (!testFile || (file.startsWith('src/main/') && !inTestDirectory)) add('i18n-catalog', file)
    // Renderer unused-key analysis still reads tests, including those under src/main.
    add('i18n-unused', file)
    if (!inTestDirectory && !/\.test\.tsx?$/.test(file)) add('i18n-hardcoded', file)
  }
  return {
    tasks: Object.keys(checkTasks).filter((task) => reasons[task]),
    projects: testProjects.filter((project) => projects.has(project)),
    platform,
    reasons
  }
}

export function changedFiles(cwd, base = 'origin/main', head = 'HEAD', local = true) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
  const baseCommit = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim()
  const headCommit = git('rev-parse', '--verify', '--end-of-options', `${head}^{commit}`).trim()
  const comparison = local ? git('merge-base', baseCommit, headCommit).trim() : baseCommit
  const files = git('diff', '--name-only', '--no-renames', '-z', comparison, headCommit).split('\0')
  if (local) {
    files.push(...git('diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD').split('\0'))
    files.push(...git('diff', '--name-only', '--no-renames', '-z').split('\0'))
    files.push(...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'))
  }
  return [...new Set(files.filter(Boolean))]
}

export function isRendererTranslationValueOnly(cwd, base, head) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    const from = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim()
    const to = git('rev-parse', '--verify', '--end-of-options', `${head}^{commit}`).trim()
    const files = git('diff', '--name-status', '--no-renames', '-z', from, to).split('\0').slice(0, -1)
    if (!files.length) return false
    const isCatalog = (value) =>
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.values(value).every((entry) => typeof entry === 'string')
    for (let i = 0; i < files.length; i += 2) {
      const [status, path] = [files[i], files[i + 1]]
      if (status !== 'M' || !/^src\/renderer\/i18n\/locales\/[a-z]{2}-[a-z]{2}\.json$/.test(path)) return false
      const before = JSON.parse(git('cat-file', 'blob', `${from}:${path}`))
      const after = JSON.parse(git('cat-file', 'blob', `${to}:${path}`))
      if (!isCatalog(before) || !isCatalog(after)) return false
      const keys = Object.keys(before)
      if (keys.length !== Object.keys(after).length || keys.some((key) => !Object.hasOwn(after, key))) return false
      if (!keys.some((key) => before[key] !== after[key])) return false
      if (keys.some((key) => translationMarkerMismatch(before[key], after[key]))) return false
    }
    return true
  } catch {
    return false
  }
}

export function selectedGroups(plan) {
  return {
    repository: plan.tasks.some((task) => checkTasks[task].group === 'repository'),
    lint: plan.tasks.includes('lint'),
    types: plan.tasks.some((task) => checkTasks[task].group === 'types'),
    i18n: plan.tasks.some((task) => checkTasks[task].group === 'i18n'),
    main: plan.projects.includes('main'),
    platform: plan.platform,
    renderer: plan.projects.includes('renderer'),
    packages: plan.projects.some((project) => !['main', 'preload', 'renderer'].includes(project))
  }
}

export function verifyResults(plan, results, groups = Object.keys(selectedGroups(plan))) {
  const selected = selectedGroups(plan)
  for (const group of groups) {
    if (!Object.hasOwn(selected, group)) throw new Error(`Unknown validation group: ${group}`)
    const required = selected[group]
    if (required && results[group] !== 'success')
      throw new Error(`${group}: expected success, received ${results[group] ?? 'missing'}`)
    if (!required && results[group] !== 'skipped' && results[group] !== 'success')
      throw new Error(`${group}: unexpected result ${results[group] ?? 'missing'}`)
  }
}
