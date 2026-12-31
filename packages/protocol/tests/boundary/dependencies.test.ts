import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { API, ModuleKind, ScriptTarget } from '@typescript/native/sync'
import { afterAll, describe, expect, it } from 'vitest'

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
const manifest = JSON.parse(read('../../package.json')) as {
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  exports?: Record<string, unknown>
}
const lockfile = read('../../../../pnpm-lock.yaml')

function importerDependencies(importer: string): string[] {
  const lines = lockfile.split('\n')
  const start = lines.indexOf(`  ${importer}:`)
  if (start < 0) throw new Error(`${importer} is not in pnpm-lock.yaml`)
  const names: string[] = []
  let inDependencies = false
  for (const line of lines.slice(start + 1)) {
    if (line === '' || /^ {2}\S/.test(line)) break
    if (/^ {4}\S/.test(line)) inDependencies = line === '    dependencies:'
    else if (inDependencies && /^ {6}\S/.test(line)) {
      names.push(
        line
          .trim()
          .replace(/:$/, '')
          .replace(/^'(.*)'$/, '$1')
      )
    }
  }
  return names
}

describe('@cherrystudio/protocol package boundary', () => {
  const api = new API()
  afterAll(() => api.close())

  const transpile = (entryRelativePath: string) =>
    api.transpileModule(read(entryRelativePath), {
      compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.ESNext, verbatimModuleSyntax: true }
    }).outputText

  it('declares zero runtime, peer, or optional dependencies and matches pnpm-lock.yaml', () => {
    expect(manifest.dependencies).toBeUndefined()
    expect(manifest.peerDependencies).toBeUndefined()
    expect(manifest.optionalDependencies).toBeUndefined()
    expect(importerDependencies('packages/protocol')).toEqual([])
  })

  it('exposes only the documented sealed protocol subpaths', () => {
    expect(Object.keys(manifest.exports ?? {})).toEqual([
      './domain/agent-session',
      './domain/entity',
      './domain/mcp',
      './domain/plugin-event',
      './domain/plugin-slots',
      './domain/plugin-surfaces',
      './ui/diff',
      './domain/version-control',
      './ui/right-panel',
      './domain/command-target',
      './ui/menu'
    ])
  })

  it('erases to empty runtime modules with zero runtime imports', () => {
    for (const entry of [
      '../../src/domain/agentSession.ts',
      '../../src/domain/commandTarget.ts',
      '../../src/domain/entity.ts',
      '../../src/domain/mcp.ts',
      '../../src/domain/pluginEvent.ts',
      '../../src/domain/pluginSlots.ts',
      '../../src/domain/pluginSurfaces.ts',
      '../../src/domain/diff.ts',
      '../../src/ui/diff.ts',
      '../../src/domain/versionControl.ts',
      '../../src/ui/menu.ts',
      '../../src/ui/rightPanel.ts'
    ]) {
      const emitted = transpile(entry)
        .replace(/^\s*export\s*\{\s*\}\s*;?\s*$/gm, '')
        .trim()
      expect(emitted, `Protocol subpath must be type-only: ${entry}`).toBe('')
    }
  })

  it('stays free of concrete plugin or domain-specific SPI leaks', () => {
    const forbidden =
      /\b(?:git|github|gitlab|ghCli|gh-cli|vcs|codeHosting|code-hosting|worktree|pullRequest|working-tree|staged|unstaged|branch-range|merge-base|commit|pull-request)\b/i
    for (const entry of [
      '../../src/domain/agentSession.ts',
      '../../src/domain/commandTarget.ts',
      '../../src/domain/entity.ts',
      '../../src/domain/mcp.ts',
      '../../src/domain/pluginEvent.ts',
      '../../src/domain/pluginSlots.ts',
      '../../src/domain/pluginSurfaces.ts',
      '../../src/domain/diff.ts',
      '../../src/ui/diff.ts',
      '../../src/domain/versionControl.ts',
      '../../src/ui/menu.ts',
      '../../src/ui/rightPanel.ts'
    ]) {
      expect(read(entry)).not.toMatch(forbidden)
    }
  })
})
