import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const repositoryFiles = [
  'oxlint.repository.config.mjs',
  'scripts/lint/repository-rules.mjs',
  'scripts/lint/react-rules.mjs',
  'tsconfig.web.json',
  'tsconfig.node.json',
  'packages/agent-runtime/package.json',
  'packages/agent-behavior/package.json',
  'packages/agent-runtime-pi-durable/package.json',
  'packages/agent-runtime-claude-code/package.json',
  'packages/agent-behavior/src/index.ts',
  'packages/agent-behavior/src/core/facts.ts'
]

type Diagnostic = {
  code: string
  filename: string
  message: string
  severity: string
  labels: { span: { line: number } }[]
}

export function lintFixture(
  source: string,
  file: string,
  config?: { jsPlugins: string[]; rules: Record<string, string> }
) {
  const directory = mkdtempSync(join(tmpdir(), 'cherry-oxlint-'))
  try {
    let configFile = 'oxlint.repository.config.mjs'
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
    }

    const target = join(directory, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, source)
    const result = spawnSync(join(root, 'node_modules/.bin/oxlint'), ['-c', configFile, '-f', 'json', file], {
      cwd: directory,
      encoding: 'utf8'
    })
    if (result.error) throw result.error
    if (!result.stdout.trimStart().startsWith('{')) throw new Error(result.stdout || result.stderr)
    const { diagnostics } = JSON.parse(result.stdout) as { diagnostics: Diagnostic[] }
    return diagnostics.map((diagnostic) => ({
      ...diagnostic,
      ruleId: diagnostic.code.replace(/^([^()]+)\(([^()]+)\)$/u, '$1/$2'),
      line: diagnostic.labels[0]?.span.line
    }))
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
}
