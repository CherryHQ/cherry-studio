import { type Node, SyntaxKind } from '@typescript/native/ast'
import {
  isCallExpression,
  isIdentifier,
  isImportDeclaration,
  isNamedImports,
  isNewExpression,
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
  // in the catalog sits at the construction site, not inside a t() call. The
  // construction hands the message to a helper imported from a localizable-message
  // module (new LocalizableError(...)), so the keys are read exactly there —
  // an unrelated `key:` property elsewhere in the file stays out of the catalog.
  let storesLocalizableMessages = false
  const localizableNames = new Set<string>()
  for (const statement of source.statements) {
    if (
      !isImportDeclaration(statement) ||
      !isStringLiteral(statement.moduleSpecifier) ||
      (statement.moduleSpecifier.text !== '@main/i18n' &&
        !statement.moduleSpecifier.text.endsWith('localizableMessage'))
    )
      continue
    const clause = statement.importClause
    const bindings = clause?.namedBindings
    if (statement.moduleSpecifier.text.endsWith('localizableMessage')) {
      storesLocalizableMessages = true
      if (clause?.phaseModifier === SyntaxKind.TypeKeyword || !bindings || !isNamedImports(bindings)) continue
      for (const binding of bindings.elements) {
        if (!binding.isTypeOnly) localizableNames.add(binding.name.text)
      }
      continue
    }
    if (clause?.phaseModifier === SyntaxKind.TypeKeyword || !bindings || !isNamedImports(bindings)) continue
    for (const binding of bindings.elements) {
      if (!binding.isTypeOnly && (binding.propertyName ?? binding.name).text === 't') names.add(binding.name.text)
    }
  }
  const keys: string[] = []
  const dynamic: string[] = []
  if (!names.size && !storesLocalizableMessages) return { keys, dynamic }
  // The object a `key:` property belongs to counts as a stored message only when
  // it is handed to one of those helpers or is the value the file returns to its
  // caller (a bare `return { key: ... }`, an arrow's concise body); any other
  // `key:` — a column id, a cache entry — is unrelated state and must not enter
  // the catalog checks.
  const insideLocalizableConstruction = (start: Node): boolean => {
    let child = start
    let parent = child.parent
    while (parent.kind !== SyntaxKind.SourceFile) {
      if (
        (isCallExpression(parent) || isNewExpression(parent)) &&
        isIdentifier(parent.expression) &&
        localizableNames.has(parent.expression.text)
      ) {
        return true
      }
      // A bare `return { key: ... }` (or an arrow's concise body) builds the stored
      // message to hand back to the caller; the key is spent the same way.
      if (
        parent.kind === SyntaxKind.ReturnStatement ||
        (parent.kind === SyntaxKind.ArrowFunction && child.kind !== SyntaxKind.Block)
      ) {
        return true
      }
      child = parent
      parent = parent.parent
    }
    return false
  }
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
      isStringLiteral(node.initializer) &&
      insideLocalizableConstruction(node)
    ) {
      keys.push(node.initializer.text)
    }
    node.forEachChild(visit)
  }
  visit(source)
  return { keys, dynamic }
}
