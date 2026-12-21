import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { type Node, ScriptKind, SyntaxKind } from '@typescript/native/ast'
import {
  isCallExpression,
  isExportDeclaration,
  isIdentifier,
  isImportDeclaration,
  isStringLiteral
} from '@typescript/native/ast/is'
import { API, ModuleKind, ScriptTarget } from '@typescript/native/sync'
import { describe, expect, it } from 'vitest'

describe('Pi Durable behavior boundary', () => {
  it('has no external executable dependency after TypeScript erases type imports', () => {
    using api = new API()
    const root = new URL('../../', import.meta.url)
    const portable = ['src/behavior/core/', 'src/behavior/orchestration/', 'src/behavior/ports/']
    const fixtures = ['tests/contract/', 'tests/fake/']
    for (const dir of [...portable, ...fixtures]) {
      const allowed = (fixtures.includes(dir) ? [...portable, ...fixtures] : portable).map(
        (path) => new URL(path, root).href
      )
      const folder = new URL(dir, root)
      for (const path of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
        if (!path.endsWith('.ts') || path.endsWith('.test.ts')) continue
        const file = pathToFileURL(join(fileURLToPath(folder), path))
        const emitted = api.transpileModule(readFileSync(file, 'utf8'), {
          compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.ESNext, verbatimModuleSyntax: true }
        }).outputText
        using parsed = api.createSourceFile(file.pathname, emitted, { scriptKind: ScriptKind.JS })
        const visit = (node: Node) => {
          let specifier: Node | undefined
          if (isImportDeclaration(node) || isExportDeclaration(node)) specifier = node.moduleSpecifier
          if (
            isCallExpression(node) &&
            (node.expression.kind === SyntaxKind.ImportKeyword ||
              (isIdentifier(node.expression) && node.expression.text === 'require'))
          )
            specifier = node.arguments[0]
          if (specifier) {
            if (!isStringLiteral(specifier)) throw new Error(`Dynamic dependency in ${file.pathname}`)
            expect(specifier.text.startsWith('.'), `${file.pathname}: ${specifier.text}`).toBe(true)
            const target = new URL(specifier.text, file)
            expect(
              allowed.some((prefix) => target.href.startsWith(prefix)),
              `${file.pathname} → ${specifier.text}`
            ).toBe(true)
          }
          node.forEachChild(visit)
        }
        visit(parsed.sourceFile)
      }
    }
  })
})
