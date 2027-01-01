import { readdirSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

import { type Node, ScriptKind, SyntaxKind } from '@typescript/native/ast'
import {
  isCallExpression,
  isClassDeclaration,
  isExportDeclaration,
  isExportKeyword,
  isFunctionDeclaration,
  isIdentifier,
  isImportDeclaration,
  isInterfaceDeclaration,
  isJsxText,
  isNamedExports,
  isNoSubstitutionTemplateLiteral,
  isPropertySignatureDeclaration,
  isMethodSignatureDeclaration,
  isStringLiteral,
  isStringTextContainingNode,
  isTypeAliasDeclaration,
  isVariableStatement
} from '@typescript/native/ast/is'
import { API, JsxEmit, ModuleKind, ScriptTarget } from '@typescript/native/sync'
import { afterAll, describe, expect, it } from 'vitest'

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
const manifest = JSON.parse(read('../../package.json')) as {
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  optionalDependencies?: Record<string, string>
  exports?: Record<string, { default: string }>
}
const rendererModules = [
  '../../../../src/renderer/utils/pluginUi.ts',
  '../../../../src/renderer/utils/agentPluginSlots.ts',
  '../../../../src/renderer/hooks/plugins/pluginScope.ts',
  '../../../../src/renderer/hooks/plugins/agentScope.ts',
  '../../../../src/renderer/types/plugin.ts'
]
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

describe('@cherrystudio/plugin-sdk package boundary', () => {
  const api = new API()
  afterAll(() => api.close())

  function visitSource(fileName: string, text: string, visitor: (node: Node) => void, scriptKind = ScriptKind.TS) {
    using parsed = api.createSourceFile(fileName, text, { scriptKind })
    const visit = (node: Node) => {
      visitor(node)
      node.forEachChild(visit)
    }
    visit(parsed.sourceFile)
  }

  function collectRuntimeImports(entryRelativePath: string): string[] {
    const emitted = api.transpileModule(read(entryRelativePath), {
      compilerOptions: {
        target: ScriptTarget.ES2022,
        module: ModuleKind.ESNext,
        jsx: JsxEmit.ReactJSX,
        verbatimModuleSyntax: true
      }
    }).outputText
    const specifiers: string[] = []
    visitSource(
      'emitted.js',
      emitted,
      (node) => {
        let specifier: Node | undefined
        if (isImportDeclaration(node) || isExportDeclaration(node)) specifier = node.moduleSpecifier
        if (
          isCallExpression(node) &&
          (node.expression.kind === SyntaxKind.ImportKeyword ||
            (isIdentifier(node.expression) && node.expression.text === 'require'))
        ) {
          specifier = node.arguments[0]
        }
        if (specifier && isStringLiteral(specifier)) specifiers.push(specifier.text)
      },
      ScriptKind.JS
    )
    return specifiers
  }

  it('limits runtime dependencies to contracts, transport and Server queries', () => {
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual([
      '@cherrystudio/gen-ui-protocol',
      '@modelcontextprotocol/core',
      '@modelcontextprotocol/server',
      '@orpc/client',
      '@orpc/contract',
      '@orpc/server',
      '@standard-schema/spec',
      '@tanstack/query-core'
    ])
    expect(Object.keys(manifest.peerDependencies ?? {}).sort()).toEqual(['react', 'react-dom', 'react-reconciler'])
    for (const name of Object.keys(manifest.peerDependencies ?? {})) {
      expect(manifest.peerDependenciesMeta?.[name]?.optional, name).toBe(true)
    }
    expect(manifest.optionalDependencies).toBeUndefined()
  })

  it('keeps declared direct dependencies aligned with pnpm-lock.yaml', () => {
    expect(importerDependencies('packages/plugin-sdk').sort()).toEqual(Object.keys(manifest.dependencies ?? {}).sort())
  })

  it('exposes the documented server, Worker and isolated page entries', () => {
    expect(Object.keys(manifest.exports ?? {})).toEqual([
      '.',
      './api',
      './build',
      './gen-ui',
      './gen-ui/jsx-runtime',
      './gen-ui/jsx-dev-runtime',
      './gen-ui/worker',
      './server',
      './server/agent',
      './page/react',
      './page'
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

  it('keeps src/shared free of runtime external dependencies after type erasure', () => {
    const specifiers = collectRuntimeImports('../../src/shared/index.ts')
    expect(specifiers).toEqual([])
  })

  it('limits the Worker adapter to React, its reconciler and the portable catalog', () => {
    const allowed = ['react', 'react-reconciler', 'react-reconciler/constants.js', '@cherrystudio/gen-ui-protocol']
    expect(collectRuntimeImports('../../src/shared/genUi.ts')).toEqual(['@cherrystudio/gen-ui-protocol'])
    for (const file of readdirSync(new URL('../../src/worker/', import.meta.url))) {
      const entry = '../../src/worker/' + file
      for (const specifier of collectRuntimeImports(entry)) {
        if (specifier.startsWith('.'))
          expect(posix.join(posix.dirname(entry), specifier)).toMatch(/^\.\.\/\.\.\/src\/(?:worker\/|shared\/genUi$)/)
        else expect(allowed).toContain(specifier)
      }
    }
  })

  it('keeps renderer slot and scope modules free of Node, server, Zod, and protocol runtime imports', () => {
    for (const entry of rendererModules) {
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
    for (const entry of ['../../src/server/index.ts', '../../src/server/agent/index.ts', '../../src/server/genUi.ts']) {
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
    const check = (file: string, forbidden: RegExp) =>
      visitSource(file, read(file), (node) => {
        if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))
          expect(node.text, file).not.toMatch(forbidden)
      })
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
      '../../src/shared/genUi.ts',
      '../../src/server/genUi.ts',
      '../../src/server/index.ts',
      '../../src/server/agent/index.ts',
      '../../src/worker/index.ts',
      '../../src/worker/renderer.ts',
      ...rendererModules,
      '../../../../src/main/data/db/schemas/pluginStorage.ts',
      '../../../../src/main/data/services/PluginStorageService.ts',
      '../../../../src/main/services/plugins/PluginRegistryService.ts',
      '../../../../src/main/services/plugins/HookRegistry.ts',
      '../../../../src/main/services/plugins/serverPluginApi.ts',
      '../../../../src/main/services/plugins/host/runtime.ts',
      '../../../../src/main/services/plugins/host/ipcTransport.ts',
      '../../../../src/main/ipc/handlers/plugin.ts',
      '../../../../src/shared/ipc/schemas/plugin.ts',
      '../../../../src/renderer/services/plugins/rendererPluginApi.ts',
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

    // Scan code tokens rather than raw text so documentation comments may name the domains they describe.
    const findLeakedTokens = (fileName: string, source: string): string[] => {
      const leaked: string[] = []
      visitSource(fileName, source, (node) => {
        if (!(isIdentifier(node) || isStringTextContainingNode(node) || isJsxText(node))) return
        const match = node.text.match(forbiddenCoreTokens)
        if (match) leaked.push(match[0])
      })
      return leaked
    }

    for (const rel of coreFiles) {
      expect(
        findLeakedTokens(rel, read(rel)),
        `Concrete plugin/domain token leaked into host SDK or plugin infra: ${rel}`
      ).toEqual([])
    }

    expect(findLeakedTokens('comments.ts', '// Older VCS worktree\nexport const name = "workspace"')).toEqual([])
    expect(findLeakedTokens('code.ts', 'export const value = "worktree"')).toEqual(['worktree'])
  })

  it('keeps renderer providers and retired escape hatches out of all exported SDK entries', () => {
    const forbiddenExports = [
      'PluginUiHostBridge',
      'PluginUiHostProvider',
      'PluginScopeProvider',
      'useOptionalPluginUiHostBridge',
      'usePluginScopeId',
      'useCurrentPluginId',
      'createPluginRpcClient',
      'AgentSessionPluginProvider',
      'AgentSessionPluginBridgeValue',
      'AgentSurface',
      'AgentSurfaceProvider',
      'useHostActions',
      'PluginHostActions',
      'sendAgentPrompt',
      'PluginHostBridge',
      'PluginSessionHost',
      'useRegisterPluginSender'
    ]
    const collectExports = (entryPath: string): Set<string> => {
      const names = new Set<string>()
      visitSource(entryPath, read(entryPath), (node) => {
        if (isExportDeclaration(node) && node.exportClause && isNamedExports(node.exportClause)) {
          for (const spec of node.exportClause.elements) {
            names.add(spec.name.text)
            if (spec.propertyName) names.add(spec.propertyName.text)
          }
        }
        if (
          (isFunctionDeclaration(node) ||
            isInterfaceDeclaration(node) ||
            isTypeAliasDeclaration(node) ||
            isClassDeclaration(node)) &&
          node.name &&
          node.modifiers?.some(isExportKeyword)
        ) {
          names.add(node.name.text)
        }
        if (isVariableStatement(node) && node.modifiers?.some(isExportKeyword)) {
          for (const decl of node.declarationList.declarations) {
            if (isIdentifier(decl.name)) names.add(decl.name.text)
          }
        }
      })
      return names
    }

    const entries = Object.values(manifest.exports ?? {}).map((entry) => entry.default)
    for (const entry of new Set(entries)) {
      expect(entry).toMatch(/^\.\/src\//)
      const exported = collectExports('../../' + entry)
      for (const symbol of forbiddenExports) {
        expect(exported.has(symbol), `${entry} must not export ${symbol}`).toBe(false)
      }
    }

    const sessionActionMembers = new Set<string>()
    const agentScope = '../../../../src/renderer/hooks/plugins/agentScope.ts'
    visitSource(agentScope, read(agentScope), (node) => {
      if (isInterfaceDeclaration(node) && node.name.text === 'AgentSessionActions') {
        for (const member of node.members) {
          if (
            (isPropertySignatureDeclaration(member) || isMethodSignatureDeclaration(member)) &&
            isIdentifier(member.name)
          ) {
            sessionActionMembers.add(member.name.text)
          }
        }
      }
    })
    expect(sessionActionMembers.has('openDiffReview')).toBe(true)
    expect(sessionActionMembers.has('sendAgentPrompt')).toBe(false)
  })
})
