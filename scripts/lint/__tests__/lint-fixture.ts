import { spawnSync } from 'node:child_process'
import { copyFileSync, globSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const require = createRequire(import.meta.url)
const binary = join(dirname(require.resolve('oxlint/package.json')), 'bin/oxlint')
const repositoryFiles = [
  'oxlint.config.mts',
  ...globSync('scripts/lint/*.mjs', { cwd: root }),
  'tsconfig.web.json',
  'tsconfig.node.json',
  'packages/agent-runtime/package.json',
  'packages/agent-runtime-pi-durable/package.json',
  'packages/agent-runtime-pi-durable/src/index.ts',
  'packages/agent-runtime-pi-durable/src/behavior/core/facts.ts',
  'packages/agent-runtime-claude-code/package.json'
]

type Diagnostic = {
  code: string
  filename: string
  message: string
  help?: string
  severity: string
  labels: { span: { line: number } }[]
}

export function lintFixture(
  source: string,
  file: string,
  config?: { jsPlugins: string[]; rules: Record<string, string> }
) {
  return lintSources({ [file]: source }, { config }).diagnostics
}

export function lintSources(
  files: Record<string, string>,
  {
    config,
    denyWarnings = false,
    env = process.env
  }: {
    config?: { jsPlugins: string[]; rules: Record<string, string> }
    denyWarnings?: boolean
    env?: NodeJS.ProcessEnv
  } = {}
) {
  const directory = mkdtempSync(join(tmpdir(), 'cherry-oxlint-'))
  try {
    let configFile = 'fixture.config.mts'
    if (config) {
      configFile = '.oxlintrc.json'
      writeFileSync(join(directory, configFile), JSON.stringify({ categories: { correctness: 'off' }, ...config }))
    } else {
      for (const name of repositoryFiles) {
        const destination = join(directory, name)
        mkdirSync(dirname(destination), { recursive: true })
        copyFileSync(join(root, name), destination)
      }
      for (const name of ['src/renderer/pages', 'src/renderer/services/topic']) {
        mkdirSync(join(directory, name), { recursive: true })
      }
      writeFileSync(join(directory, 'src/renderer/services/topic/index.ts'), 'export {}')
      symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'junction')
      writeFileSync(
        join(directory, configFile),
        "import config from './oxlint.config.mts'\nexport default { ...config, options: { ...config.options, typeAware: false } }"
      )
    }

    for (const [file, source] of Object.entries(files)) {
      const target = join(directory, file)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, source)
    }
    const flags = denyWarnings ? ['--deny-warnings'] : []
    const result = spawnSync(
      process.execPath,
      [binary, '-c', configFile, '-f', 'json', ...flags, ...Object.keys(files)],
      {
        cwd: directory,
        encoding: 'utf8',
        env
      }
    )
    if (result.error) throw result.error
    if (!result.stdout.trimStart().startsWith('{')) throw new Error(result.stdout || result.stderr)
    const { diagnostics } = JSON.parse(result.stdout) as { diagnostics: Diagnostic[] }
    return {
      status: result.status,
      diagnostics: diagnostics.map((diagnostic) => ({
        ...diagnostic,
        ruleId: diagnostic.code.replace(/^([^()]+)\(([^()]+)\)$/u, '$1/$2'),
        line: diagnostic.labels[0]?.span.line
      }))
    }
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
}
