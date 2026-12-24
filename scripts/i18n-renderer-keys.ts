import { type Node, SyntaxKind } from '@typescript/native/ast'
import {
  isCallExpression,
  isConditionalExpression,
  isIdentifier,
  isImportDeclaration,
  isJsxAttribute,
  isJsxExpression,
  isJsxOpeningElement,
  isJsxSelfClosingElement,
  isNamedImports,
  isNoSubstitutionTemplateLiteral,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isStringLiteral,
  isTypeReferenceNode,
  isVariableDeclaration
} from '@typescript/native/ast/is'
import type { API } from '@typescript/native/sync'

const DEFAULT_NAMESPACE = 'translation'
const I18N_MODULES = new Set(['i18next', '@renderer/i18n', '@renderer/i18n/resolver'])
const REACT_I18NEXT_MODULE = 'react-i18next'

function getLiteralText(node: Node | undefined): string | null {
  if (!node) return null
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text
  return null
}

function isDefaultNamespaceArg(arg: Node | undefined): boolean {
  if (!arg) return true
  if (isIdentifier(arg) && arg.text === 'undefined') return true
  return getLiteralText(arg) === DEFAULT_NAMESPACE
}

function hasCustomNamespaceOption(optionsArg: Node | undefined): boolean {
  if (!optionsArg || !isObjectLiteralExpression(optionsArg)) return false
  for (const prop of optionsArg.properties) {
    if (!isPropertyAssignment(prop)) continue
    const propName = isIdentifier(prop.name) ? prop.name.text : isStringLiteral(prop.name) ? prop.name.text : null
    if (propName === 'ns') {
      return !isDefaultNamespaceArg(prop.initializer)
    }
  }
  return false
}

function collectLiteralKeysFromExpr(expr: Node | undefined, out: string[]): void {
  if (!expr) return
  if (isParenthesizedExpression(expr)) {
    collectLiteralKeysFromExpr(expr.expression, out)
    return
  }
  const literal = getLiteralText(expr)
  if (literal !== null) {
    out.push(literal)
    return
  }
  if (isConditionalExpression(expr)) {
    collectLiteralKeysFromExpr(expr.whenTrue, out)
    collectLiteralKeysFromExpr(expr.whenFalse, out)
  }
}

/**
 * Collect statically known literal translation keys referenced in a renderer source file
 * via `useTranslation()`, `i18n.t()`, `t: TFunction`, or `<Trans i18nKey=... />`.
 *
 * Non-literal dynamic expressions (e.g. `t(tool.labelKey)`) and non-default namespaces
 * (e.g. plugin namespaces via `useTranslation(ns)` or `{ ns: 'plugin:...' }`) are skipped.
 */
export function collectRendererTranslationKeys(api: API, content: string, filename: string): string[] {
  using parsed = api.createSourceFile(filename, content)
  const source = parsed.sourceFile

  const translators = new Set<string>()
  const i18nObjects = new Set<string>()
  const useTranslationHooks = new Set<string>()
  const transComponents = new Set<string>()
  const tFunctionTypes = new Set<string>()

  for (const statement of source.statements) {
    if (!isImportDeclaration(statement) || !isStringLiteral(statement.moduleSpecifier)) continue
    const specifier = statement.moduleSpecifier.text
    const clause = statement.importClause
    if (!clause) continue
    const isTypeOnlyDecl = clause.phaseModifier === SyntaxKind.TypeKeyword
    const bindings = clause.namedBindings

    if (I18N_MODULES.has(specifier)) {
      if (!isTypeOnlyDecl && clause.name) {
        i18nObjects.add(clause.name.text)
      }
      if (bindings && isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const importedName = (el.propertyName ?? el.name).text
          if (importedName === 'TFunction') {
            tFunctionTypes.add(el.name.text)
            continue
          }
          if (isTypeOnlyDecl || el.isTypeOnly) continue
          if (importedName === 't') translators.add(el.name.text)
          else if (importedName === 'default') i18nObjects.add(el.name.text)
        }
      }
      continue
    }

    if (specifier === REACT_I18NEXT_MODULE && bindings && isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const importedName = (el.propertyName ?? el.name).text
        if (importedName === 'TFunction') {
          tFunctionTypes.add(el.name.text)
          continue
        }
        if (isTypeOnlyDecl || el.isTypeOnly) continue
        if (importedName === 'useTranslation') useTranslationHooks.add(el.name.text)
        else if (importedName === 'Trans') transComponents.add(el.name.text)
      }
    }
  }

  if (
    !translators.size &&
    !i18nObjects.size &&
    !useTranslationHooks.size &&
    !transComponents.size &&
    !tFunctionTypes.size
  ) {
    return []
  }

  const collectBindings = (node: Node) => {
    if (
      useTranslationHooks.size > 0 &&
      isVariableDeclaration(node) &&
      node.initializer &&
      isCallExpression(node.initializer) &&
      isIdentifier(node.initializer.expression) &&
      useTranslationHooks.has(node.initializer.expression.text) &&
      isObjectBindingPattern(node.name)
    ) {
      const isDefaultNs = isDefaultNamespaceArg(node.initializer.arguments[0])
      for (const el of node.name.elements) {
        if (!el.name || !isIdentifier(el.name)) continue
        const propName = el.propertyName && isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
        if (propName === 't' && isDefaultNs) translators.add(el.name.text)
        else if (propName === 'i18n') i18nObjects.add(el.name.text)
      }
    }

    if (
      tFunctionTypes.size > 0 &&
      isParameterDeclaration(node) &&
      isIdentifier(node.name) &&
      node.type &&
      isTypeReferenceNode(node.type) &&
      isIdentifier(node.type.typeName) &&
      tFunctionTypes.has(node.type.typeName.text)
    ) {
      translators.add(node.name.text)
    }

    node.forEachChild(collectBindings)
  }
  collectBindings(source)

  if (!translators.size && !i18nObjects.size && !transComponents.size) {
    return []
  }

  const keys: string[] = []
  const visit = (node: Node) => {
    if (isCallExpression(node)) {
      const expr = node.expression
      const isTranslatorCall =
        (isIdentifier(expr) && translators.has(expr.text)) ||
        (isPropertyAccessExpression(expr) &&
          isIdentifier(expr.expression) &&
          i18nObjects.has(expr.expression.text) &&
          expr.name.text === 't')

      if (isTranslatorCall && !hasCustomNamespaceOption(node.arguments[1])) {
        collectLiteralKeysFromExpr(node.arguments[0], keys)
      }
    }

    if (
      transComponents.size > 0 &&
      (isJsxOpeningElement(node) || isJsxSelfClosingElement(node)) &&
      isIdentifier(node.tagName) &&
      transComponents.has(node.tagName.text)
    ) {
      let i18nKeyAttr: Node | undefined
      let hasCustomNs = false
      for (const prop of node.attributes.properties) {
        if (!isJsxAttribute(prop) || !isIdentifier(prop.name)) continue
        if (prop.name.text === 'i18nKey') {
          i18nKeyAttr = prop.initializer
        } else if (prop.name.text === 'ns') {
          const nsExpr =
            prop.initializer && isJsxExpression(prop.initializer) ? prop.initializer.expression : prop.initializer
          if (!isDefaultNamespaceArg(nsExpr)) hasCustomNs = true
        }
      }
      if (!hasCustomNs && i18nKeyAttr) {
        if (isJsxExpression(i18nKeyAttr)) {
          collectLiteralKeysFromExpr(i18nKeyAttr.expression, keys)
        } else {
          collectLiteralKeysFromExpr(i18nKeyAttr, keys)
        }
      }
    }

    node.forEachChild(visit)
  }
  visit(source)

  return keys
}
