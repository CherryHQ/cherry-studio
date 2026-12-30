import { readFileSync } from 'node:fs'

import type { Node } from '@typescript/native/ast'
import * as ts from '@typescript/native/ast/is'
import { API } from '@typescript/native/sync'
import { expect, it } from 'vitest'

import { DefaultPreferences, preferenceSensitivity } from '@shared/data/preference/preferenceSchemas'
import { isSensitivePreference } from '@shared/data/preference/vaultPreferences'

const suspect = /token|secret|pass(word)?|api_?key|access_?key/i

// Empty defaults cannot expose optional fields. Follow local type references including Record values.
function missingDeclarations(keys: string[], schemas: string, types: string) {
  using api = new API()
  const content = types + '\n' + schemas
  using parsed = api.createSourceFile('preferences.ts', content)
  const source = parsed.sourceFile
  const text = (node: Node) => content.slice(node.pos, node.end).trim()
  const declarations = new Map<string, Node>()
  for (const node of source.statements) {
    if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) declarations.set(node.name.text, node)
  }
  const missing = new Set<string>()
  const fields: Record<string, boolean | Record<string, boolean>> = preferenceSensitivity
  for (const key of keys) {
    if (suspect.test(key) && !Object.hasOwn(fields, key)) missing.add(key)
  }
  function checkProperty(node: Node) {
    if (ts.isPropertySignatureDeclaration(node) && ts.isStringLiteral(node.name) && node.type) {
      const key = node.name.text
      const declared = fields[key]
      const seen = new Set<Node>()
      function visit(field: Node) {
        if (seen.has(field)) return
        seen.add(field)
        if (ts.isTypeReferenceNode(field)) {
          const ref = declarations.get(text(field.typeName).replace(/^PreferenceTypes\./, ''))
          if (ref) visit(ref)
        }
        if (ts.isPropertySignatureDeclaration(field) && field.type && /\bstring\b/.test(text(field.type))) {
          const name = text(field.name).replace(/['"]/g, '')
          if (suspect.test(name) && (typeof declared !== 'object' || typeof declared[name] !== 'boolean')) {
            missing.add(key + '.' + name)
          }
        }
        field.forEachChild(visit)
      }
      visit(node.type)
    } else node.forEachChild(checkProperty)
  }
  const schema = declarations.get('PreferenceSchemas')!
  checkProperty(schema)
  return [...missing]
}

it('requires explicit sensitivity for credential-like preference keys and nested strings', () => {
  const source = (name: string) => readFileSync('src/shared/data/preference/' + name + '.ts', 'utf8')
  expect(
    missingDeclarations(Object.keys(DefaultPreferences.default), source('preferenceSchemas'), source('preferenceTypes'))
  ).toEqual([])
  expect(
    missingDeclarations(
      ['demo.token'],
      "interface PreferenceSchemas { default: { 'demo.settings': Record<string, Item> } }",
      'type Item = { apiKeys?: string[]; password: string | null }'
    )
  ).toEqual(['demo.token', 'demo.settings.apiKeys', 'demo.settings.password'])
  for (const [key, declaration] of Object.entries(preferenceSensitivity)) {
    const expected = typeof declaration === 'object' ? Object.values(declaration).includes(true) : declaration
    expect(isSensitivePreference(key)).toBe(expected)
  }
  expect(isSensitivePreference('app.notification.daily_budget.tokens')).toBe(false)
  expect(isSensitivePreference('chat.input.show_estimated_tokens')).toBe(false)
})
