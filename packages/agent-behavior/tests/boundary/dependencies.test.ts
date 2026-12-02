import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
const manifest = JSON.parse(read('../../package.json')) as Record<string, Record<string, unknown> | undefined>
const lockfile = read('../../../../pnpm-lock.yaml')

/** Runtime dependency names of one importer in pnpm-lock.yaml (v9 layout: two-space importer, four-space section). */
function importerDependencies(importer: string): string[] {
  const lines = lockfile.split('\n')
  const start = lines.indexOf(`  ${importer}:`)
  if (start < 0) throw new Error(`${importer} is not in pnpm-lock.yaml`)
  const names: string[] = []
  let inDependencies = false
  for (const line of lines.slice(start + 1)) {
    if (line === '' || /^ {2}\S/.test(line)) break
    if (/^ {4}\S/.test(line)) inDependencies = line === '    dependencies:'
    else if (inDependencies && /^ {6}\S/.test(line))
      names.push(
        line
          .trim()
          .replace(/:$/, '')
          .replace(/^'(.*)'$/, '$1')
      )
  }
  return names
}

describe('package boundary', () => {
  // Catches a runtime dependency (Pi, a logger, an AI SDK) or a peer slipping into a package that must stay harness-neutral.
  it('depends at runtime only on @cherrystudio/agent-runtime', () => {
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(['@cherrystudio/agent-runtime'])
    expect(manifest.peerDependencies).toBeUndefined()
    expect(manifest.optionalDependencies).toBeUndefined()
  })

  it('keeps declared direct dependencies aligned with the lockfile', () => {
    expect(importerDependencies('packages/agent-behavior')).toEqual(Object.keys(manifest.dependencies ?? {}))
  })

  it('has no external executable dependency after TypeScript erases type imports', () => {
    const root = new URL('../../src/', import.meta.url)
    const pending = [new URL('index.ts', root), new URL('testing.ts', root)]
    const seen = new Set<string>()
    while (pending.length > 0) {
      const file = pending.pop()!
      if (seen.has(file.href)) continue
      seen.add(file.href)
      expect(file.href.startsWith(root.href), file.href).toBe(true)
      const emitted = ts.transpileModule(readFileSync(file, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true }
      }).outputText
      const parsed = ts.createSourceFile(file.pathname, emitted, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)
      const visit = (node: ts.Node) => {
        let specifier: ts.Node | undefined
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier
        if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
        )
          specifier = node.arguments[0]
        if (specifier) {
          if (!ts.isStringLiteral(specifier)) throw new Error(`Dynamic dependency in ${file.pathname}`)
          expect(specifier.text.startsWith('.'), `${file.pathname}: ${specifier.text}`).toBe(true)
          pending.push(new URL(`${specifier.text}.ts`, file))
        }
        ts.forEachChild(node, visit)
      }
      visit(parsed)
    }
    expect(seen.size).toBeGreaterThan(1)
  })

  // Catches a further entry point that would let adapters bypass the sealed barrel; "./testing" keeps the fake and
  // contract cases out of the production entry.
  it('exports only "." and "./testing"', () => {
    expect(Object.keys(manifest.exports ?? {})).toEqual(['.', './testing'])
  })

  it('exposes only the fake and the contract cases through "./testing"', () => {
    const specifiers = [...read('../../src/testing.ts').matchAll(/from '([^']+)'/g)].map(([, specifier]) => specifier)
    expect(specifiers.length).toBeGreaterThan(0)
    for (const specifier of specifiers) expect(specifier).toMatch(/^\.\/(contract|fake)\//)
  })
})
