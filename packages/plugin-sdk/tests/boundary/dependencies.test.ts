import { readdirSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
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
const apiFiles = readdirSync(new URL('../../src/api/', import.meta.url), { recursive: true })
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => '../../src/api/' + file)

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
  it('allows only protocol, oRPC, and Standard Schema dependencies', () => {
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual([
      '@cherrystudio/protocol',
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

  it('exposes only the documented sealed host-owned subpath exports', () => {
    expect(Object.keys(manifest.exports ?? {})).toEqual([
      '.',
      './api',
      './server',
      './server/agent',
      './ui',
      './ui/agent'
    ])
  })

  it('keeps the callable host API independent of external runtime imports', () => {
    for (const file of apiFiles)
      expect(
        collectRuntimeImports(file).filter((spec) => {
          const target = posix.join(posix.dirname(file), spec)
          return !spec.startsWith('.') || !(target.startsWith('../../src/api/') || target === '../../src/shared')
        }),
        file
      ).toEqual([])
  })

  it('compiles the shared SDK and correlated API boundary fixtures cleanly under TypeScript 5.x', () => {
    const sdkRoot = fileURLToPath(new URL('../..', import.meta.url))
    const configPath = fileURLToPath(new URL('../../tsconfig.shared.json', import.meta.url))
    const raw = ts.readConfigFile(configPath, ts.sys.readFile)
    if (raw.error) throw new Error(ts.flattenDiagnosticMessageText(raw.error.messageText, '\n'))
    const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, sdkRoot)
    expect(parsed.errors).toEqual([])
    const program = ts.createProgram(parsed.fileNames, parsed.options)
    expect(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual(
      []
    )
  })

  it('keeps src/shared free of runtime external dependencies after type erasure', () => {
    const specifiers = collectRuntimeImports('../../src/shared/index.ts')
    expect(specifiers).toEqual([])
  })

  it('keeps src/ui free of Node, server, Zod, and protocol runtime imports after type erasure', () => {
    for (const entry of ['../../src/ui/index.ts', '../../src/ui/agent/index.ts']) {
      const specifiers = collectRuntimeImports(entry)
      for (const specifier of specifiers) {
        expect(specifier).not.toMatch(
          /^(?:node:|electron|zod|@orpc\/server|@cherrystudio\/sandbox|@cherrystudio\/protocol)/
        )
        expect(specifier).not.toMatch(/\/server(?:\/|$)/)
      }
    }
  })

  it('keeps src/server free of React, UI, protocol runtime, and host alias imports after type erasure', () => {
    for (const entry of ['../../src/server/index.ts', '../../src/server/agent/index.ts']) {
      const specifiers = collectRuntimeImports(entry)
      for (const specifier of specifiers) {
        expect(specifier).not.toMatch(
          /^(?:react|react-dom|@cherrystudio\/ui|@cherrystudio\/protocol|@main|@renderer|@data|@application|@logger|@shared)/
        )
      }
    }
  })

  it('keeps Fork behind Workspace and the execution registry independent of installation policy', () => {
    const main = '../../../../src/main/'
    const fork = main + 'ai/agentSession/fork/'
    const check = (file: string, forbidden: RegExp) => {
      const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest)
      const visit = (node: ts.Node) => {
        if (ts.isStringLiteralLike(node)) expect(node.text, file).not.toMatch(forbidden)
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    const files = readdirSync(new URL(fork, import.meta.url), { recursive: true })
    for (const file of files) {
      if (!file.endsWith('.ts') || file.includes('__tests__')) continue
      check(fork + file, /@cherrystudio\/plugin-sdk|PluginRegistryService|services\/plugins/)
    }
    check(main + 'services/plugins/PluginRegistryService.ts', /PluginManagerService|features\/plugins/)
  })

  // Second-Plugin Test guard: ensures the entire host plugin SDK and generic Main/Renderer host
  // plumbing stay free of concrete plugin IDs or domain-specific SPI leaks.
  it('keeps plugin-sdk and core host plugin infrastructure free of concrete plugin or domain leaks', () => {
    const coreFiles = [
      ...apiFiles,
      '../../src/shared/index.ts',
      '../../src/server/index.ts',
      '../../src/server/agent/index.ts',
      '../../src/ui/index.ts',
      '../../src/ui/agent/index.ts',
      '../../../../src/main/data/db/schemas/pluginStorage.ts',
      '../../../../src/main/data/services/PluginStorageService.ts',
      '../../../../src/main/services/plugins/PluginRegistryService.ts',
      '../../../../src/main/services/plugins/HookRegistry.ts',
      '../../../../src/main/services/plugins/serverPluginApi.ts',
      '../../../../src/main/services/plugins/host/runtime.ts',
      '../../../../src/main/services/plugins/host/ipcTransport.ts',
      '../../../../src/main/ipc/handlers/plugin.ts',
      '../../../../src/shared/ipc/schemas/plugin.ts',
      '../../../../src/renderer/services/plugins/PluginApiService.ts',
      '../../../../src/renderer/services/plugins/hostApiTransport.ts',
      '../../../../src/renderer/services/plugins/uiPluginRegistry.ts',
      '../../../../src/renderer/services/plugins/pluginActivation.ts',
      '../../../../src/renderer/services/plugins/uiContributions.ts',
      '../../../../src/renderer/components/plugins/CherryPluginUiHostProvider.tsx',
      '../../../../src/renderer/pages/extensions/plugins/PluginsSettings.tsx',
      '../../../../src/renderer/pages/extensions/plugins/PluginSettingsDetail.tsx'
    ]
    const forbiddenCoreTokens =
      /\b(?:git|github|gitlab|ghCli|gh-cli|vcs|codeHosting|code-hosting|worktree|pullRequest)\b/i

    for (const rel of coreFiles) {
      const source = read(rel)
      expect(source, `Concrete plugin/domain token leaked into host SDK or plugin infra: ${rel}`).not.toMatch(
        forbiddenCoreTokens
      )
    }
  })
})
