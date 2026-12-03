import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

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

function collectRuntimeImports(entryRelativePath: string): string[] {
  const fileUrl = new URL(entryRelativePath, import.meta.url)
  const emitted = ts.transpileModule(readFileSync(fileUrl, 'utf8'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: true
    }
  }).outputText
  const parsed = ts.createSourceFile(fileUrl.pathname, emitted, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)
  const specifiers: string[] = []
  const visit = (node: ts.Node) => {
    let specifier: ts.Node | undefined
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      specifier = node.arguments[0]
    }
    if (specifier && ts.isStringLiteral(specifier)) {
      specifiers.push(specifier.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return specifiers
}

describe('@cherrystudio/plugin-sdk package boundary', () => {
  it('allows only oRPC and Standard Schema runtime dependencies', () => {
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual([
      '@orpc/client',
      '@orpc/contract',
      '@orpc/server',
      '@standard-schema/spec'
    ])
    expect(Object.keys(manifest.peerDependencies ?? {})).toEqual(['react'])
    expect(manifest.optionalDependencies).toBeUndefined()
  })

  it('keeps declared direct dependencies aligned with pnpm-lock.yaml', () => {
    expect(importerDependencies('packages/plugin-sdk').sort()).toEqual(Object.keys(manifest.dependencies ?? {}).sort())
  })

  it('exposes only the documented sealed subpath exports', () => {
    expect(Object.keys(manifest.exports ?? {})).toEqual([
      '.',
      './server',
      './server/session',
      './server/agent',
      './server/vcs',
      './server/code-hosting',
      './ui',
      './ui/agent'
    ])
  })

  it('keeps src/shared free of runtime external dependencies after type erasure', () => {
    const specifiers = collectRuntimeImports('../../src/shared/index.ts')
    expect(specifiers).toEqual([])
  })

  it('keeps src/ui free of Node, server, and Zod runtime imports after type erasure', () => {
    for (const entry of ['../../src/ui/index.ts', '../../src/ui/agent/index.ts']) {
      const specifiers = collectRuntimeImports(entry)
      for (const specifier of specifiers) {
        expect(specifier).not.toMatch(/^(?:node:|electron|zod|@orpc\/server|@cherrystudio\/sandbox)/)
        expect(specifier).not.toMatch(/\/server(?:\/|$)/)
      }
    }
  })

  it('keeps src/server free of React, UI, and host alias imports after type erasure', () => {
    for (const entry of [
      '../../src/server/index.ts',
      '../../src/server/session/index.ts',
      '../../src/server/agent/index.ts',
      '../../src/server/vcs/index.ts',
      '../../src/server/codeHosting/index.ts'
    ]) {
      const specifiers = collectRuntimeImports(entry)
      for (const specifier of specifiers) {
        expect(specifier).not.toMatch(
          /^(?:react|react-dom|@cherrystudio\/ui|@main|@renderer|@data|@application|@logger|@shared)/
        )
      }
    }
  })

  // Second-Plugin Test guard: catches concrete plugin IDs or domain-specific prefixes leaking into
  // generic plugin infrastructure across SDK core and Main/Renderer host plumbing.
  it('keeps core plugin infrastructure free of concrete plugin or domain-specific leaks', () => {
    const coreFiles = [
      '../../src/shared/index.ts',
      '../../src/server/index.ts',
      '../../src/ui/index.ts',
      '../../../../src/main/services/plugins/PluginRegistryService.ts',
      '../../../../src/main/ipc/handlers/plugin.ts',
      '../../../../src/shared/ipc/schemas/plugin.ts',
      '../../../../src/renderer/services/plugins/uiPluginRegistry.ts',
      '../../../../src/renderer/components/plugins/CherryPluginUiHostProvider.tsx',
      '../../../../src/renderer/pages/settings/PluginsSettings/PluginsSettings.tsx',
      '../../../../src/renderer/pages/settings/PluginsSettings/PluginSettingsDetail.tsx'
    ]
    const forbiddenCoreTokens =
      /\b(?:git|github|gitlab|ghCli|gh-cli|vcs|codeHosting|code-hosting|worktree|pullRequest)\b/i

    for (const rel of coreFiles) {
      const source = read(rel)
      expect(source, `Concrete plugin/domain token leaked into generic layer: ${rel}`).not.toMatch(forbiddenCoreTokens)
    }
  })

  // Vendor-neutrality guard on domain SPIs: prevents one concrete tool or hosting vendor from
  // leaking into shared provider contracts.
  it('keeps abstract vcs and code-hosting SPIs free of single-vendor terms', () => {
    const vcsSource = read('../../src/server/vcs/index.ts')
    expect(vcsSource).not.toMatch(/\b(?:git|non-git|mingit|github|gitlab|mercurial|jujutsu)\b/i)

    const codeHostingSource = read('../../src/server/codeHosting/index.ts')
    expect(codeHostingSource).not.toMatch(/\b(?:github|gitlab|bitbucket|gitea|ghCli|gh-cli|glab)\b/i)
  })
})
