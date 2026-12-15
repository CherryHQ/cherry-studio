import { type Node, SyntaxKind } from '@typescript/native/ast'
import {
  isCallExpression,
  isIdentifier,
  isImportDeclaration,
  isNamedImports,
  isPropertyAssignment,
  isStringLiteral
} from '@typescript/native/ast/is'
import type { API } from '@typescript/native/sync'

/** Collect literal translation keys without interpreting comments, strings or regexes as calls. */
export function collectMainTranslationKeys(
  api: API,
  content: string,
  filename: string
): { keys: string[]; dynamic: string[] } {
  using parsed = api.createSourceFile(filename, content)
  const source = parsed.sourceFile
  const names = new Set<string>()
  // A stored diagnostic (LocalizableMessage) carries its key in a `key:` property
  // to be re-rendered later by a dynamic t() call, so the literal that must exist
  // in the catalog sits at the construction site, not inside a t() call. Files
  // importing a localizable-message module spend their keys right there.
  let storesLocalizableMessages = false
  for (const statement of source.statements) {
    if (
      !isImportDeclaration(statement) ||
      !isStringLiteral(statement.moduleSpecifier) ||
      (statement.moduleSpecifier.text !== '@main/i18n' &&
        !statement.moduleSpecifier.text.endsWith('localizableMessage'))
    )
      continue
    if (statement.moduleSpecifier.text.endsWith('localizableMessage')) {
      storesLocalizableMessages = true
      continue
    }
    const clause = statement.importClause
    const bindings = clause?.namedBindings
    if (clause?.phaseModifier === SyntaxKind.TypeKeyword || !bindings || !isNamedImports(bindings)) continue
    for (const binding of bindings.elements) {
      if (!binding.isTypeOnly && (binding.propertyName ?? binding.name).text === 't') names.add(binding.name.text)
    }
  }
  const keys: string[] = []
  const dynamic: string[] = []
  if (!names.size && !storesLocalizableMessages) return { keys, dynamic }
  const visit = (node: Node) => {
    if (isCallExpression(node) && isIdentifier(node.expression) && names.has(node.expression.text)) {
      const key = node.arguments[0]
      if (key && isStringLiteral(key)) keys.push(key.text)
      else dynamic.push(node.getText(source).slice(0, 80).split('\n')[0])
    } else if (
      storesLocalizableMessages &&
      isPropertyAssignment(node) &&
      isIdentifier(node.name) &&
      node.name.text === 'key' &&
      isStringLiteral(node.initializer)
    ) {
      keys.push(node.initializer.text)
    }
    node.forEachChild(visit)
  }
  visit(source)
  return { keys, dynamic }
}
