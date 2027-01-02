/**
 * Read-only AST audit script for UI composition baseline metrics (#30924 / S0-a).
 *
 * Uses `oxc-parser` (never the classic `typescript` package) to scan `src/renderer`
 * and `packages/ui/src` without modifying files. All rules are deterministic,
 * immune to comments/strings, and ordered by POSIX path and source position so
 * repeated runs on the same commit emit byte-for-byte identical output.
 *
 * Known boundaries:
 * - Generated icon directories `packages/ui/src/components/icons/{general,models,providers}`
 *   (emitted by `packages/ui/scripts/icons-generate.ts`) and `*.gen.*` files are excluded from
 *   scanning, while handwritten `packages/ui/src/components/icons/*.ts` and
 *   `packages/ui/src/components/primitives/avatar.tsx` remain scanned.
 * - Only single-file `const` bindings are resolved for dynamic className/classNames;
 *   cross-file variables and arbitrary runtime helpers are not traced.
 * - `packages/ui/package.json` `exports` is loaded dynamically at runtime.
 * - Scope `renderer` is the primary cross-package metric for `rawButton` and
 *   `undeclaredUiDeepImport`; `packagesUi` is reported separately to avoid
 *   internal path aliases masking renderer debt.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseSync, visitorKeys } from 'oxc-parser'

export const AUDIT_SCHEMA_VERSION = '1.0.0'
export const DEFAULT_SCOPES = ['src/renderer', 'packages/ui/src'] as const

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const EXCLUDED_DIRS = new Set([
  'node_modules',
  'dist',
  'out',
  'build',
  'coverage',
  '__tests__',
  '__mocks__',
  '__snapshots__',
  'stories'
])
// Mirrors OUTPUT_DIR_MAP in packages/ui/scripts/icons-generate.ts
const EXCLUDED_RELATIVE_DIRS = new Set([
  'packages/ui/src/components/icons/general',
  'packages/ui/src/components/icons/models',
  'packages/ui/src/components/icons/providers'
])
const EXCLUDED_FILE_RE = /(?:\.(?:test|spec|stories)\.[^.]+|\.d\.ts|\.gen\.[^.]+)$/i
const CLASS_HELPER_NAMES = new Set(['cn', 'clsx', 'twMerge', 'classNames'])
const NON_SELF_VARIANT_RE =
  /^(?:\*|\*\*|before|after|file|placeholder|selection|marker|backdrop|first-line|first-letter|\[)/

const DIALOG_OVERRIDE_RE =
  /^(?:(?:max-w|min-w|w)-|(?:p|px|py|pt|pr|pb|pl|ps|pe|gap|gap-x|gap-y)-|rounded(?:$|[-/])|shadow(?:$|[-/])|border(?:$|[-/])|bg-|ring(?:$|[-/])|z-|animate-|duration-|animation-duration-)/
const POPOVER_OVERRIDE_RE =
  /^(?:rounded(?:$|[-/])|shadow(?:$|[-/])|border(?:$|[-/])|ring(?:$|[-/])|bg-|(?:p|px|py|pt|pr|pb|pl|ps|pe)-)/

const EXPRESSION_WRAPPERS = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion'
])

const STRIP_EXTENSION_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/

export const AUDIT_RULES = {
  rawButton: {
    id: 'rawButton',
    title: 'Raw HTML <button> elements',
    scopes: ['renderer', 'packagesUi'],
    criterion:
      'JSXOpeningElement with JSXIdentifier name "button". Primary metric is byScope.renderer; packagesUi includes primitive button implementations.'
  },
  undeclaredUiDeepImport: {
    id: 'undeclaredUiDeepImport',
    title: 'Undeclared @cherrystudio/ui/* deep imports',
    scopes: ['renderer', 'packagesUi'],
    criterion:
      'Static/re-export/static dynamic import()/require() targeting @cherrystudio/ui/* not matched by packages/ui/package.json exports (excluding generated icon directories packages/ui/src/components/icons/{general,models,providers}). Primary metric is byScope.renderer.'
  },
  rendererDirectRadixImport: {
    id: 'rendererDirectRadixImport',
    title: 'Direct @radix-ui/* imports in renderer',
    scopes: ['renderer'],
    criterion:
      'Imports/re-exports/static dynamic import()/require() in src/renderer targeting @radix-ui or @radix-ui/*. packages/ui/src is excluded as the wrapper layer.'
  },
  popupConfirmCall: {
    id: 'popupConfirmCall',
    title: 'popup.confirm() calls in renderer',
    scopes: ['renderer'],
    criterion:
      'CallExpression calling popup.confirm(...) or popup["confirm"](...) (including optional calls and popup-service aliases). popupService.showConfirm("confirm", ...) is reported separately in breakdown.showConfirm and excluded from total.'
  },
  localOverlayOverrides: {
    id: 'localOverlayOverrides',
    title: 'Local Dialog/Popover/Tooltip overrides in renderer (Option A)',
    scopes: ['renderer'],
    criterion:
      'Per-element overrides on @cherrystudio/ui overlay components: DialogContent (overlayClassName or self-utility width/padding/gap/surface/motion/z-index), PopoverContent (non-bare surface or padding), Tooltip/TooltipContent (className or classNames.content/arrow; classNames.placeholder exempted). Single-file const bindings resolved; cross-file dynamic classes not traced.'
  },
  duplicatedRecipes: {
    id: 'duplicatedRecipes',
    title: 'Key duplicated UI recipes in renderer',
    scopes: ['renderer'],
    criterion:
      'Deterministic 8 sub-items: 6 runtime local component consumer imports only (Selector, CopyButton, ActionIconButton, HorizontalScrollContainer, Sidebar/Tooltip + OverflowTooltip, chat/primitives; excluding type-only imports, barrel re-exports, and self-imports within components/chat/primitives/) plus 2 JSX compositions (inlineConfirmDialogRecipe excluding ConfirmPopupItem/ConfirmActionPopup, inlineSearchInputRecipe minimal container with direct Input and Search within depth 2 outside buttons).'
  }
} as const

export type AuditCategory = keyof typeof AUDIT_RULES

export interface UiExportMatcher {
  exact?: string
  prefix?: string
  suffix?: string
}

export interface AuditFinding {
  category: AuditCategory
  column: number
  detail: string
  file: string
  line: number
  ruleId: string
  scope: string
}

export interface AuditOptions {
  rootDir?: string
  scopes?: readonly string[]
  uiPackageJsonPath?: string
}

export interface AuditReport {
  counts: {
    duplicatedRecipes: {
      breakdown: {
        chatLocalPrimitivesImport: number
        inlineConfirmDialogRecipe: number
        inlineSearchInputRecipe: number
        legacyLocalSelectorImport: number
        localActionIconButtonImport: number
        localCopyButtonImport: number
        localHorizontalScrollImport: number
        localTooltipWrapperImport: number
      }
      total: number
    }
    localOverlayOverrides: {
      breakdown: {
        dialog: number
        popover: number
        tooltip: number
      }
      total: number
    }
    popupConfirmCall: {
      breakdown: {
        popupConfirm: number
        showConfirm: number
      }
      total: number
    }
    rawButton: {
      byScope: Record<string, number>
      primaryRenderer: number
      total: number
    }
    rendererDirectRadixImport: {
      byPackage: Record<string, number>
      total: number
    }
    undeclaredUiDeepImport: {
      byScope: Record<string, number>
      bySpecifier: Record<string, number>
      bySpecifierByScope: Record<string, Record<string, number>>
      primaryRenderer: number
      total: number
    }
  }
  declaredUiExports: string[]
  findings?: AuditFinding[]
  parseErrors: Array<{ file: string; message: string }>
  rules: typeof AUDIT_RULES
  scannedFiles: {
    byScope: Record<string, number>
    total: number
  }
  schemaVersion: typeof AUDIT_SCHEMA_VERSION
  scopes: string[]
}

export interface RunCliOptions {
  cwd?: string
  stderr?: Pick<typeof process.stderr, 'write'>
  stdout?: Pick<typeof process.stdout, 'write'>
}

type AstNode = Record<string, unknown> & {
  end?: number
  start?: number
  type: string
}

interface ImportedBinding {
  importedName: string
  isTypeOnly: boolean
  source: string
}

interface ResolvedJsxComponent {
  exportedName: string
  source: string
}

interface FileContext {
  constBindings: Map<string, AstNode>
  file: string
  importedBindings: Map<string, ImportedBinding>
  lineStarts: number[]
  scope: string
}

const AMBIGUOUS_CONST = Symbol('ambiguous-const')

function compareCodepoint(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function toPosix(p: string): string {
  return p.replaceAll('\\', '/')
}

function sortRecord(record: Record<string, number>): Record<string, number> {
  const sorted: Record<string, number> = {}
  for (const key of Object.keys(record).sort(compareCodepoint)) {
    sorted[key] = record[key]
  }
  return sorted
}

function incrementRecord(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1
}

function scopeKeyForPath(relativeScope: string): string {
  const normalized = toPosix(relativeScope)
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '')
  if (normalized === 'src/renderer' || normalized.startsWith('src/renderer/')) return 'renderer'
  if (normalized === 'packages/ui/src' || normalized.startsWith('packages/ui/src/')) return 'packagesUi'
  return normalized || 'root'
}

function isAstNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'
}

function computeLineStarts(source: string): number[] {
  const starts = [0]
  for (let i = 0; i < source.length; i += 1) {
    const ch = source.charCodeAt(i)
    if (ch === 10) {
      starts.push(i + 1)
    } else if (ch === 13) {
      if (i + 1 < source.length && source.charCodeAt(i + 1) === 10) {
        i += 1
      }
      starts.push(i + 1)
    }
  }
  return starts
}

function offsetToLocation(lineStarts: readonly number[], offset: number | undefined): { column: number; line: number } {
  const target = typeof offset === 'number' && offset >= 0 ? offset : 0
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (lineStarts[mid] <= target) low = mid
    else high = mid - 1
  }
  return { line: low + 1, column: target - lineStarts[low] + 1 }
}

function unwrapExpression(node: AstNode | undefined): AstNode | undefined {
  let current = node
  while (current && EXPRESSION_WRAPPERS.has(current.type)) {
    current = isAstNode(current.expression) ? current.expression : undefined
  }
  return current
}

function getStaticString(node: unknown): string | undefined {
  if (!isAstNode(node)) return undefined
  const target =
    node.type === 'JSXExpressionContainer' ? (isAstNode(node.expression) ? node.expression : undefined) : node
  const unwrapped = unwrapExpression(target)
  if (!unwrapped) return undefined
  if (unwrapped.type === 'Literal' && typeof unwrapped.value === 'string') {
    return unwrapped.value
  }
  if (
    unwrapped.type === 'TemplateLiteral' &&
    Array.isArray(unwrapped.expressions) &&
    unwrapped.expressions.length === 0 &&
    Array.isArray(unwrapped.quasis) &&
    unwrapped.quasis.length === 1 &&
    isAstNode(unwrapped.quasis[0])
  ) {
    const value = unwrapped.quasis[0].value as { cooked?: unknown } | undefined
    return typeof value?.cooked === 'string' ? value.cooked : undefined
  }
  return undefined
}

function getIdentifierOrStringKey(node: unknown): string | undefined {
  if (!isAstNode(node)) return undefined
  if (node.type === 'Identifier' && typeof node.name === 'string') return node.name
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  return undefined
}

function getMemberPropertyName(member: AstNode): string | undefined {
  if (member.type !== 'MemberExpression' && member.type !== 'OptionalMemberExpression') return undefined
  if (member.computed) return getStaticString(member.property)
  if (isAstNode(member.property) && member.property.type === 'Identifier' && typeof member.property.name === 'string') {
    return member.property.name
  }
  return undefined
}

function getImportSpecifierName(node: unknown): string | undefined {
  if (!isAstNode(node)) return undefined
  if (node.type === 'Identifier' && typeof node.name === 'string') return node.name
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  return undefined
}

function visitAst(node: AstNode, enter: (node: AstNode, parents: readonly AstNode[]) => void): void {
  const parents: AstNode[] = []
  const walk = (current: AstNode): void => {
    enter(current, parents)
    const keys = visitorKeys[current.type]
    if (!keys) return
    parents.push(current)
    for (const key of keys) {
      const value = current[key]
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) walk(item)
        }
      } else if (isAstNode(value)) {
        walk(value)
      }
    }
    parents.pop()
  }
  walk(node)
}

function collectFileContext(program: AstNode, file: string, scope: string, source: string): FileContext {
  const importedBindings = new Map<string, ImportedBinding>()
  const constRaw = new Map<string, AstNode | typeof AMBIGUOUS_CONST>()

  visitAst(program, (node) => {
    if (node.type === 'ImportDeclaration') {
      const sourceSpecifier = getStaticString(node.source)
      if (!sourceSpecifier || !Array.isArray(node.specifiers)) return
      const declarationIsType = node.importKind === 'type'
      for (const rawSpec of node.specifiers) {
        if (!isAstNode(rawSpec)) continue
        const local = isAstNode(rawSpec.local) && typeof rawSpec.local.name === 'string' ? rawSpec.local.name : ''
        if (!local) continue
        if (rawSpec.type === 'ImportSpecifier') {
          const importedName = getImportSpecifierName(rawSpec.imported)
          if (!importedName) continue
          importedBindings.set(local, {
            source: sourceSpecifier,
            importedName,
            isTypeOnly: declarationIsType || rawSpec.importKind === 'type'
          })
        } else if (rawSpec.type === 'ImportDefaultSpecifier') {
          importedBindings.set(local, {
            source: sourceSpecifier,
            importedName: 'default',
            isTypeOnly: declarationIsType
          })
        } else if (rawSpec.type === 'ImportNamespaceSpecifier') {
          importedBindings.set(local, {
            source: sourceSpecifier,
            importedName: '*',
            isTypeOnly: declarationIsType
          })
        }
      }
      return
    }

    if (node.type === 'VariableDeclaration' && node.kind === 'const' && Array.isArray(node.declarations)) {
      for (const decl of node.declarations) {
        if (!isAstNode(decl) || decl.type !== 'VariableDeclarator') continue
        if (!isAstNode(decl.id) || decl.id.type !== 'Identifier' || typeof decl.id.name !== 'string') continue
        if (!isAstNode(decl.init)) continue
        const name = decl.id.name
        if (constRaw.has(name)) {
          constRaw.set(name, AMBIGUOUS_CONST)
        } else {
          constRaw.set(name, decl.init)
        }
      }
    }
  })

  const constBindings = new Map<string, AstNode>()
  for (const [name, value] of constRaw) {
    if (value !== AMBIGUOUS_CONST) constBindings.set(name, value)
  }

  return {
    file,
    scope,
    lineStarts: computeLineStarts(source),
    importedBindings,
    constBindings
  }
}

function isUiPackageSource(source: string): boolean {
  return source === '@cherrystudio/ui' || source.startsWith('@cherrystudio/ui/')
}

function isRadixPackageSource(source: string): boolean {
  return source === '@radix-ui' || source.startsWith('@radix-ui/')
}

function radixPackageName(specifier: string): string {
  if (specifier === '@radix-ui') return specifier
  const parts = specifier.split('/')
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier
}

function resolveJsxComponent(nameNode: unknown, ctx: FileContext): ResolvedJsxComponent | undefined {
  if (!isAstNode(nameNode)) return undefined
  if (nameNode.type === 'JSXIdentifier' && typeof nameNode.name === 'string') {
    if (/^[a-z]/.test(nameNode.name)) return undefined
    const binding = ctx.importedBindings.get(nameNode.name)
    if (!binding || binding.importedName === '*') return undefined
    return { source: binding.source, exportedName: binding.importedName }
  }
  if (nameNode.type === 'JSXMemberExpression') {
    if (!isAstNode(nameNode.object) || nameNode.object.type !== 'JSXIdentifier') return undefined
    if (typeof nameNode.object.name !== 'string') return undefined
    if (!isAstNode(nameNode.property) || nameNode.property.type !== 'JSXIdentifier') return undefined
    if (typeof nameNode.property.name !== 'string') return undefined
    const binding = ctx.importedBindings.get(nameNode.object.name)
    if (!binding || binding.importedName !== '*') return undefined
    return { source: binding.source, exportedName: nameNode.property.name }
  }
  return undefined
}

function getJsxAttribute(openingElement: AstNode, attrName: string): AstNode | undefined {
  if (!Array.isArray(openingElement.attributes)) return undefined
  for (const attr of openingElement.attributes) {
    if (!isAstNode(attr) || attr.type !== 'JSXAttribute') continue
    if (isAstNode(attr.name) && attr.name.type === 'JSXIdentifier' && attr.name.name === attrName) {
      return attr
    }
  }
  return undefined
}

function isExplicitlyEmptyValue(attr: AstNode): boolean {
  if (attr.value === null || attr.value === undefined) return false
  if (!isAstNode(attr.value)) return false
  if (attr.value.type === 'Literal') {
    return attr.value.value === '' || attr.value.value === null
  }
  if (attr.value.type === 'JSXExpressionContainer') {
    const expr = isAstNode(attr.value.expression) ? unwrapExpression(attr.value.expression) : undefined
    if (!expr) return true
    if (expr.type === 'JSXEmptyExpression') return true
    if (expr.type === 'Identifier' && expr.name === 'undefined') return true
    if (expr.type === 'Literal' && (expr.value === '' || expr.value === null)) return true
  }
  return false
}

function splitTailwindVariants(token: string): { utility: string; variants: string[] } {
  const parts: string[] = []
  let current = ''
  let bracketDepth = 0
  let parenDepth = 0
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]
    if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    if (ch === ':' && bracketDepth === 0 && parenDepth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return { variants: parts.slice(0, -1), utility: parts[parts.length - 1] }
}

function tokenizeClassString(str: string): string[] {
  return str
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function extractClassTokens(node: unknown, constBindings: Map<string, AstNode>, visited = new Set<string>()): string[] {
  if (!isAstNode(node)) return []
  const current = unwrapExpression(node)
  if (!current) return []

  if (current.type === 'JSXExpressionContainer') {
    return extractClassTokens(current.expression, constBindings, visited)
  }
  if (current.type === 'Literal' && typeof current.value === 'string') {
    return tokenizeClassString(current.value)
  }
  if (current.type === 'TemplateLiteral') {
    const tokens: string[] = []
    if (Array.isArray(current.quasis)) {
      for (const quasi of current.quasis) {
        if (!isAstNode(quasi)) continue
        const cooked = (quasi.value as { cooked?: unknown } | undefined)?.cooked
        if (typeof cooked === 'string') tokens.push(...tokenizeClassString(cooked))
      }
    }
    if (Array.isArray(current.expressions)) {
      for (const expr of current.expressions) {
        tokens.push(...extractClassTokens(expr, constBindings, visited))
      }
    }
    return tokens
  }
  if (current.type === 'ArrayExpression' && Array.isArray(current.elements)) {
    const tokens: string[] = []
    for (const el of current.elements) {
      tokens.push(...extractClassTokens(el, constBindings, visited))
    }
    return tokens
  }
  if (current.type === 'CallExpression' && Array.isArray(current.arguments)) {
    const callee = isAstNode(current.callee) ? unwrapExpression(current.callee) : undefined
    const calleeName = callee?.type === 'Identifier' && typeof callee.name === 'string' ? callee.name : undefined
    if (calleeName && CLASS_HELPER_NAMES.has(calleeName)) {
      const tokens: string[] = []
      for (const arg of current.arguments) {
        tokens.push(...extractClassTokens(arg, constBindings, visited))
      }
      return tokens
    }
    return []
  }
  if (current.type === 'ObjectExpression' && Array.isArray(current.properties)) {
    const tokens: string[] = []
    for (const prop of current.properties) {
      if (!isAstNode(prop) || prop.type !== 'Property' || prop.computed) continue
      const val = isAstNode(prop.value) ? unwrapExpression(prop.value) : undefined
      if (val?.type === 'Literal' && (val.value === false || val.value === null)) continue
      if (val?.type === 'Identifier' && val.name === 'undefined') continue
      const key = getIdentifierOrStringKey(prop.key)
      if (key) tokens.push(...tokenizeClassString(key))
    }
    return tokens
  }
  if (current.type === 'ConditionalExpression') {
    return [
      ...extractClassTokens(current.consequent, constBindings, visited),
      ...extractClassTokens(current.alternate, constBindings, visited)
    ]
  }
  if (current.type === 'LogicalExpression') {
    if (current.operator === '&&') {
      return extractClassTokens(current.right, constBindings, visited)
    }
    if (current.operator === '||' || current.operator === '??') {
      return [
        ...extractClassTokens(current.left, constBindings, visited),
        ...extractClassTokens(current.right, constBindings, visited)
      ]
    }
    return []
  }
  if (current.type === 'Identifier' && typeof current.name === 'string') {
    if (visited.has(current.name)) return []
    const init = constBindings.get(current.name)
    if (!init) return []
    const nextVisited = new Set(visited)
    nextVisited.add(current.name)
    return extractClassTokens(init, constBindings, nextVisited)
  }
  return []
}

function hasMatchingSelfUtility(attr: AstNode | undefined, pattern: RegExp, ctx: FileContext): boolean {
  if (!attr || !attr.value) return false
  const tokens = extractClassTokens(attr.value, ctx.constBindings)
  for (const token of tokens) {
    const { variants, utility } = splitTailwindVariants(token)
    if (variants.some((variant) => NON_SELF_VARIANT_RE.test(variant))) continue
    const normalized = utility.replace(/^!|!$/g, '')
    if (pattern.test(normalized)) return true
  }
  return false
}

function hasTooltipSlotOverride(attr: AstNode | undefined, ctx: FileContext): boolean {
  if (!attr || !attr.value) return false
  if (!isAstNode(attr.value) || attr.value.type !== 'JSXExpressionContainer') return false
  let expr = isAstNode(attr.value.expression) ? unwrapExpression(attr.value.expression) : undefined
  const visited = new Set<string>()
  while (expr?.type === 'Identifier' && typeof expr.name === 'string') {
    if (visited.has(expr.name)) return false
    visited.add(expr.name)
    const init = ctx.constBindings.get(expr.name)
    expr = init ? unwrapExpression(init) : undefined
  }
  if (!expr || expr.type !== 'ObjectExpression' || !Array.isArray(expr.properties)) return false
  for (const prop of expr.properties) {
    if (!isAstNode(prop) || prop.type !== 'Property' || prop.computed) continue
    const key = getIdentifierOrStringKey(prop.key)
    if (key === 'content' || key === 'arrow') return true
  }
  return false
}

function resolveRendererRelativeTarget(currentFilePosix: string, specifier: string): string | undefined {
  let resolved: string
  if (specifier.startsWith('@renderer/')) {
    resolved = specifier.slice('@renderer/'.length)
  } else if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const dir = path.posix.dirname(currentFilePosix)
    const full = path.posix.resolve('/', dir, specifier).slice(1)
    if (!full.startsWith('src/renderer/')) return undefined
    resolved = full.slice('src/renderer/'.length)
  } else {
    return undefined
  }
  const stripped = resolved.replace(STRIP_EXTENSION_RE, '').replace(/\/index$/, '')
  return stripped || undefined
}

function isPopupServiceSource(currentFilePosix: string, specifier: string): boolean {
  const target = resolveRendererRelativeTarget(currentFilePosix, specifier)
  if (!target) return false
  return target === 'services/popup' || target.startsWith('services/popup/')
}

function isPopupTarget(
  objectNode: AstNode | undefined,
  expectedExport: 'popup' | 'popupService',
  ctx: FileContext
): boolean {
  const unwrapped = unwrapExpression(objectNode)
  if (!unwrapped) return false

  if (unwrapped.type === 'Identifier' && typeof unwrapped.name === 'string') {
    const binding = ctx.importedBindings.get(unwrapped.name)
    if (binding) {
      return isPopupServiceSource(ctx.file, binding.source) && binding.importedName === expectedExport
    }
    return unwrapped.name === expectedExport
  }

  if (unwrapped.type === 'MemberExpression' || unwrapped.type === 'OptionalMemberExpression') {
    const prop = getMemberPropertyName(unwrapped)
    if (prop !== expectedExport) return false
    const receiver = isAstNode(unwrapped.object) ? unwrapExpression(unwrapped.object) : undefined
    if (receiver?.type === 'Identifier' && typeof receiver.name === 'string') {
      const binding = ctx.importedBindings.get(receiver.name)
      return Boolean(binding && binding.importedName === '*' && isPopupServiceSource(ctx.file, binding.source))
    }
  }

  return false
}

function isTypeOnlyImport(node: AstNode): boolean {
  if (node.type !== 'ImportDeclaration') return false
  if (node.importKind === 'type') return true
  if (Array.isArray(node.specifiers) && node.specifiers.length > 0) {
    return node.specifiers.every(
      (spec) => isAstNode(spec) && spec.type === 'ImportSpecifier' && spec.importKind === 'type'
    )
  }
  return false
}

function duplicatedRecipeKeyForTarget(
  target: string
): keyof AuditReport['counts']['duplicatedRecipes']['breakdown'] | undefined {
  if (target === 'components/Selector') return 'legacyLocalSelectorImport'
  if (target === 'components/CopyButton') return 'localCopyButtonImport'
  if (target === 'components/ActionIconButton') return 'localActionIconButtonImport'
  if (target === 'components/HorizontalScrollContainer') return 'localHorizontalScrollImport'
  if (target === 'components/Sidebar/Tooltip' || target === 'components/OverflowTooltip')
    return 'localTooltipWrapperImport'
  if (target === 'components/chat/primitives' || target.startsWith('components/chat/primitives/')) {
    return 'chatLocalPrimitivesImport'
  }
  return undefined
}

function getElementName(jsxElement: AstNode): AstNode | undefined {
  const opening = isAstNode(jsxElement.openingElement) ? jsxElement.openingElement : undefined
  return opening && isAstNode(opening.name) ? opening.name : undefined
}

function isUiComponentElement(jsxElement: AstNode, exportedName: string, ctx: FileContext): boolean {
  const resolved = resolveJsxComponent(getElementName(jsxElement), ctx)
  return Boolean(resolved && isUiPackageSource(resolved.source) && resolved.exportedName === exportedName)
}

function isButtonElement(jsxElement: AstNode, ctx: FileContext): boolean {
  const nameNode = getElementName(jsxElement)
  if (!nameNode) return false
  if (nameNode.type === 'JSXIdentifier' && nameNode.name === 'button') return true
  return isUiComponentElement(jsxElement, 'Button', ctx)
}

function countUiButtonsInSubtree(node: AstNode, ctx: FileContext): number {
  let count = 0
  const walk = (current: AstNode): void => {
    if (current.type === 'JSXElement' && isUiComponentElement(current, 'Button', ctx)) {
      count += 1
    }
    const keys = visitorKeys[current.type]
    if (!keys) return
    for (const key of keys) {
      const value = current[key]
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) walk(item)
        }
      } else if (isAstNode(value)) {
        walk(value)
      }
    }
  }
  walk(node)
  return count
}

function isInlineConfirmDialog(dialogNode: AstNode, ctx: FileContext): boolean {
  let matched = false
  const walk = (current: AstNode, isRoot: boolean): void => {
    if (matched) return
    if (!isRoot && current.type === 'JSXElement' && isUiComponentElement(current, 'Dialog', ctx)) {
      return
    }
    if (current.type === 'JSXElement' && isUiComponentElement(current, 'DialogFooter', ctx)) {
      if (countUiButtonsInSubtree(current, ctx) >= 2) {
        matched = true
      }
      return
    }
    const keys = visitorKeys[current.type]
    if (!keys) return
    for (const key of keys) {
      const value = current[key]
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) walk(item, false)
        }
      } else if (isAstNode(value)) {
        walk(value, false)
      }
    }
  }
  walk(dialogNode, true)
  return matched
}

function collectDirectChildElements(node: unknown, out: AstNode[]): void {
  if (!isAstNode(node)) return
  if (node.type === 'JSXElement') {
    out.push(node)
    return
  }
  if (node.type === 'JSXFragment' && Array.isArray(node.children)) {
    for (const child of node.children) collectDirectChildElements(child, out)
    return
  }
  if (node.type === 'JSXExpressionContainer') {
    collectDirectChildElements(node.expression, out)
    return
  }
  if (node.type === 'ConditionalExpression') {
    collectDirectChildElements(node.consequent, out)
    collectDirectChildElements(node.alternate, out)
    return
  }
  if (node.type === 'LogicalExpression') {
    collectDirectChildElements(node.left, out)
    collectDirectChildElements(node.right, out)
    return
  }
  const unwrapped = unwrapExpression(node)
  if (unwrapped && unwrapped !== node) {
    collectDirectChildElements(unwrapped, out)
  }
}

function getDirectJsxChildElements(jsxElement: AstNode): AstNode[] {
  const result: AstNode[] = []
  if (!Array.isArray(jsxElement.children)) return result
  for (const child of jsxElement.children) {
    collectDirectChildElements(child, result)
  }
  return result
}

function hasDirectUiInput(jsxElement: AstNode, ctx: FileContext): boolean {
  return getDirectJsxChildElements(jsxElement).some((child) => isUiComponentElement(child, 'Input', ctx))
}

function hasSearchIconWithinDepth(jsxElement: AstNode, maxDepth: number, ctx: FileContext): boolean {
  const walk = (element: AstNode, depth: number): boolean => {
    if (depth > maxDepth) return false
    const resolved = resolveJsxComponent(getElementName(element), ctx)
    if (resolved?.source === 'lucide-react' && resolved.exportedName === 'Search') {
      return true
    }
    if (isButtonElement(element, ctx)) {
      return false
    }
    if (depth === maxDepth) return false
    for (const child of getDirectJsxChildElements(element)) {
      if (walk(child, depth + 1)) return true
    }
    return false
  }

  for (const child of getDirectJsxChildElements(jsxElement)) {
    if (walk(child, 1)) return true
  }
  return false
}

function isExcludedSearchWrapper(jsxElement: AstNode, ctx: FileContext): boolean {
  const nameNode = getElementName(jsxElement)
  if (!nameNode) return false
  if (nameNode.type === 'JSXIdentifier' && nameNode.name === 'SearchInput') return true
  if (
    nameNode.type === 'JSXMemberExpression' &&
    isAstNode(nameNode.object) &&
    nameNode.object.type === 'JSXIdentifier' &&
    nameNode.object.name === 'Selector' &&
    isAstNode(nameNode.property) &&
    nameNode.property.type === 'JSXIdentifier' &&
    nameNode.property.name === 'Search'
  ) {
    return true
  }
  const resolved = resolveJsxComponent(nameNode, ctx)
  if (resolved?.exportedName === 'SearchInput') return true
  return false
}

function matchesInlineSearchInput(jsxElement: AstNode, ctx: FileContext): boolean {
  if (isExcludedSearchWrapper(jsxElement, ctx)) return false
  return hasDirectUiInput(jsxElement, ctx) && hasSearchIconWithinDepth(jsxElement, 2, ctx)
}

function hasDescendantMatchingSearchInput(jsxElement: AstNode, ctx: FileContext): boolean {
  const walk = (element: AstNode, isRoot: boolean): boolean => {
    if (!isRoot && element.type === 'JSXElement' && matchesInlineSearchInput(element, ctx)) {
      return true
    }
    const keys = visitorKeys[element.type]
    if (!keys) return false
    for (const key of keys) {
      const value = element[key]
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item) && walk(item, false)) return true
        }
      } else if (isAstNode(value) && walk(value, false)) {
        return true
      }
    }
    return false
  }
  return walk(jsxElement, true)
}

function compileExportMatcher(subpath: string): UiExportMatcher {
  const fullSpecifier = subpath === '.' ? '@cherrystudio/ui' : `@cherrystudio/ui/${subpath.slice(2)}`
  const wildcardIndex = fullSpecifier.indexOf('*')
  if (wildcardIndex === -1) {
    return { exact: fullSpecifier }
  }
  return {
    prefix: fullSpecifier.slice(0, wildcardIndex),
    suffix: fullSpecifier.slice(wildcardIndex + 1)
  }
}

export async function loadUiExportMatchers(
  uiPackageJsonPath: string
): Promise<{ declaredExports: string[]; matchers: UiExportMatcher[] }> {
  let raw: string
  try {
    raw = await fs.readFile(uiPackageJsonPath, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { declaredExports: [], matchers: [] }
    }
    throw error
  }

  const parsed = JSON.parse(raw) as { exports?: unknown }
  const exportsField = parsed.exports
  let declaredExports: string[] = []
  if (typeof exportsField === 'string') {
    declaredExports = ['.']
  } else if (typeof exportsField === 'object' && exportsField !== null && !Array.isArray(exportsField)) {
    declaredExports = Object.keys(exportsField)
      .filter((key) => key.startsWith('.'))
      .sort(compareCodepoint)
  }
  return {
    declaredExports,
    matchers: declaredExports.map(compileExportMatcher)
  }
}

export function isDeclaredUiSpecifier(specifier: string, matchers: readonly UiExportMatcher[]): boolean {
  for (const matcher of matchers) {
    if (matcher.exact !== undefined && specifier === matcher.exact) return true
    if (matcher.prefix !== undefined && matcher.suffix !== undefined) {
      if (
        specifier.startsWith(matcher.prefix) &&
        specifier.endsWith(matcher.suffix) &&
        specifier.length > matcher.prefix.length + matcher.suffix.length
      ) {
        return true
      }
    }
  }
  return false
}

function isExcludedRelativePath(relPosix: string): boolean {
  const normalized = relPosix.replace(/^\.\/+/, '').replace(/\/+$/, '')
  for (const excluded of EXCLUDED_RELATIVE_DIRS) {
    if (normalized === excluded || normalized.startsWith(`${excluded}/`)) {
      return true
    }
  }
  return false
}

async function listScopeFiles(rootDir: string, relativeScope: string): Promise<string[]> {
  const scopeDir = path.resolve(rootDir, relativeScope)
  try {
    const stat = await fs.stat(scopeDir)
    if (!stat.isDirectory()) return []
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw error
  }

  if (isExcludedRelativePath(toPosix(path.relative(rootDir, scopeDir)))) return []

  const collected: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => compareCodepoint(a.name, b.name))
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        const relDir = toPosix(path.relative(rootDir, fullPath))
        if (!EXCLUDED_DIRS.has(entry.name) && !isExcludedRelativePath(relDir)) {
          await walk(fullPath)
        }
        continue
      }
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (!SOURCE_EXTENSIONS.has(ext)) continue
      if (EXCLUDED_FILE_RE.test(entry.name)) continue
      collected.push(toPosix(path.relative(rootDir, fullPath)))
    }
  }
  await walk(scopeDir)
  collected.sort(compareCodepoint)
  return collected
}

function getModuleSpecifierNode(node: AstNode): AstNode | undefined {
  if (
    node.type === 'ImportDeclaration' ||
    node.type === 'ExportAllDeclaration' ||
    node.type === 'ExportNamedDeclaration'
  ) {
    return isAstNode(node.source) ? node.source : undefined
  }
  if (node.type === 'ImportExpression') {
    return isAstNode(node.source) ? node.source : undefined
  }
  if (
    node.type === 'CallExpression' &&
    isAstNode(node.callee) &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'require' &&
    Array.isArray(node.arguments) &&
    node.arguments.length === 1 &&
    isAstNode(node.arguments[0])
  ) {
    return node.arguments[0]
  }
  return undefined
}

export async function auditUiComposition(options: AuditOptions = {}): Promise<AuditReport> {
  return auditUiCompositionInternal(options, false)
}

export async function auditUiCompositionWithDetails(
  options: AuditOptions = {}
): Promise<AuditReport & { findings: AuditFinding[] }> {
  const report = await auditUiCompositionInternal(options, true)
  return report as AuditReport & { findings: AuditFinding[] }
}

async function auditUiCompositionInternal(options: AuditOptions, includeDetails: boolean): Promise<AuditReport> {
  const rootDir = path.resolve(options.rootDir ?? process.cwd())
  const scopes = [...(options.scopes ?? DEFAULT_SCOPES)].map((s) => toPosix(s).replace(/\/+$/, ''))
  const uiPackageJsonPath = options.uiPackageJsonPath ?? path.join(rootDir, 'packages', 'ui', 'package.json')
  const { declaredExports, matchers } = await loadUiExportMatchers(uiPackageJsonPath)

  const rawButtonByScope: Record<string, number> = {}
  const undeclaredUiByScope: Record<string, number> = {}
  const undeclaredUiBySpecifier: Record<string, number> = {}
  const undeclaredUiBySpecifierByScope: Record<string, Record<string, number>> = {}
  const radixByPackage: Record<string, number> = {}
  const scannedByScope: Record<string, number> = {}

  for (const scopeInput of scopes) {
    const scope = scopeKeyForPath(scopeInput)
    rawButtonByScope[scope] ??= 0
    undeclaredUiByScope[scope] ??= 0
    undeclaredUiBySpecifierByScope[scope] ??= {}
    scannedByScope[scope] ??= 0
  }

  let popupConfirm = 0
  let showConfirm = 0
  let dialogOverrides = 0
  let popoverOverrides = 0
  let tooltipOverrides = 0

  const recipeBreakdown: AuditReport['counts']['duplicatedRecipes']['breakdown'] = {
    chatLocalPrimitivesImport: 0,
    inlineConfirmDialogRecipe: 0,
    inlineSearchInputRecipe: 0,
    legacyLocalSelectorImport: 0,
    localActionIconButtonImport: 0,
    localCopyButtonImport: 0,
    localHorizontalScrollImport: 0,
    localTooltipWrapperImport: 0
  }

  const findings: AuditFinding[] = []
  const parseErrors: Array<{ file: string; message: string }> = []
  const seenFiles = new Set<string>()

  const recordFinding = (
    ctx: FileContext,
    node: AstNode,
    category: AuditCategory,
    ruleId: string,
    detail: string
  ): void => {
    if (!includeDetails) return
    const loc = offsetToLocation(ctx.lineStarts, node.start)
    findings.push({
      category,
      column: loc.column,
      detail,
      file: ctx.file,
      line: loc.line,
      ruleId,
      scope: ctx.scope
    })
  }

  for (const scopeInput of scopes) {
    const scope = scopeKeyForPath(scopeInput)
    const files = await listScopeFiles(rootDir, scopeInput)

    for (const relFile of files) {
      if (seenFiles.has(relFile)) continue
      seenFiles.add(relFile)
      scannedByScope[scope] = (scannedByScope[scope] ?? 0) + 1

      const absPath = path.join(rootDir, relFile)
      const source = await fs.readFile(absPath, 'utf8')
      const parsed = parseSync(absPath, source)
      if (parsed.errors.length > 0) {
        for (const err of parsed.errors) {
          parseErrors.push({ file: relFile, message: err.message })
        }
      }

      const program = parsed.program as unknown as AstNode
      const ctx = collectFileContext(program, relFile, scope, source)
      const isRenderer = scope === 'renderer'
      const basename = path.posix.basename(relFile)
      const isConfirmPopupDefinitionFile =
        basename.startsWith('ConfirmPopupItem.') || basename.startsWith('ConfirmActionPopup.')

      visitAst(program, (node) => {
        if (
          node.type === 'JSXOpeningElement' &&
          isAstNode(node.name) &&
          node.name.type === 'JSXIdentifier' &&
          node.name.name === 'button'
        ) {
          incrementRecord(rawButtonByScope, scope)
          recordFinding(ctx, node, 'rawButton', 'rawButton', '<button>')
        }

        const specifierNode = getModuleSpecifierNode(node)
        if (specifierNode) {
          const specifier = getStaticString(specifierNode)
          if (specifier) {
            if (specifier.startsWith('@cherrystudio/ui/') && !isDeclaredUiSpecifier(specifier, matchers)) {
              incrementRecord(undeclaredUiByScope, scope)
              incrementRecord(undeclaredUiBySpecifier, specifier)
              undeclaredUiBySpecifierByScope[scope] ??= {}
              incrementRecord(undeclaredUiBySpecifierByScope[scope], specifier)
              recordFinding(ctx, node, 'undeclaredUiDeepImport', 'undeclaredUiDeepImport', specifier)
            }
            if (isRenderer && isRadixPackageSource(specifier)) {
              const pkg = radixPackageName(specifier)
              incrementRecord(radixByPackage, pkg)
              recordFinding(ctx, node, 'rendererDirectRadixImport', 'rendererDirectRadixImport', specifier)
            }
            if (
              isRenderer &&
              node.type !== 'ExportNamedDeclaration' &&
              node.type !== 'ExportAllDeclaration' &&
              !isTypeOnlyImport(node)
            ) {
              const target = resolveRendererRelativeTarget(relFile, specifier)
              const recipeKey = target ? duplicatedRecipeKeyForTarget(target) : undefined
              if (
                recipeKey &&
                !(
                  recipeKey === 'chatLocalPrimitivesImport' &&
                  relFile.startsWith('src/renderer/components/chat/primitives/')
                )
              ) {
                recipeBreakdown[recipeKey] += 1
                recordFinding(ctx, node, 'duplicatedRecipes', recipeKey, specifier)
              }
            }
          }
        }

        if (!isRenderer) return

        if (node.type === 'CallExpression' && isAstNode(node.callee)) {
          const callee = unwrapExpression(node.callee)
          if (callee && (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression')) {
            const propName = getMemberPropertyName(callee)
            const obj = isAstNode(callee.object) ? callee.object : undefined
            if (propName === 'confirm' && isPopupTarget(obj, 'popup', ctx)) {
              popupConfirm += 1
              recordFinding(ctx, node, 'popupConfirmCall', 'popupConfirm', 'popup.confirm()')
            } else if (
              propName === 'showConfirm' &&
              isPopupTarget(obj, 'popupService', ctx) &&
              Array.isArray(node.arguments) &&
              node.arguments.length >= 1 &&
              getStaticString(node.arguments[0]) === 'confirm'
            ) {
              showConfirm += 1
              recordFinding(ctx, node, 'popupConfirmCall', 'showConfirm', "popupService.showConfirm('confirm', ...)")
            }
          }
        }

        if (node.type === 'JSXOpeningElement') {
          const resolved = resolveJsxComponent(node.name, ctx)
          if (resolved && isUiPackageSource(resolved.source)) {
            if (resolved.exportedName === 'DialogContent') {
              const overlayAttr = getJsxAttribute(node, 'overlayClassName')
              const hasOverlay = Boolean(overlayAttr && !isExplicitlyEmptyValue(overlayAttr))
              const classNameAttr = getJsxAttribute(node, 'className')
              const hasClassOverride = hasMatchingSelfUtility(classNameAttr, DIALOG_OVERRIDE_RE, ctx)
              if (hasOverlay || hasClassOverride) {
                dialogOverrides += 1
                recordFinding(
                  ctx,
                  node,
                  'localOverlayOverrides',
                  'dialog',
                  hasOverlay ? 'DialogContent overlayClassName' : 'DialogContent className override'
                )
              }
            } else if (resolved.exportedName === 'PopoverContent') {
              const surfaceAttr = getJsxAttribute(node, 'surface')
              const isBareSurface =
                surfaceAttr !== undefined &&
                isAstNode(surfaceAttr.value) &&
                getStaticString(surfaceAttr.value) === 'bare'
              if (!isBareSurface) {
                const classNameAttr = getJsxAttribute(node, 'className')
                if (hasMatchingSelfUtility(classNameAttr, POPOVER_OVERRIDE_RE, ctx)) {
                  popoverOverrides += 1
                  recordFinding(ctx, node, 'localOverlayOverrides', 'popover', 'PopoverContent className override')
                }
              }
            } else if (resolved.exportedName === 'Tooltip' || resolved.exportedName === 'TooltipContent') {
              const classNameAttr = getJsxAttribute(node, 'className')
              const hasClassName = Boolean(classNameAttr && !isExplicitlyEmptyValue(classNameAttr))
              const classNamesAttr = getJsxAttribute(node, 'classNames')
              const hasSlotOverride = hasTooltipSlotOverride(classNamesAttr, ctx)
              if (hasClassName || hasSlotOverride) {
                tooltipOverrides += 1
                recordFinding(
                  ctx,
                  node,
                  'localOverlayOverrides',
                  'tooltip',
                  `${resolved.exportedName} ${hasClassName ? 'className' : 'classNames.content/arrow'}`
                )
              }
            }
          }
        }

        if (node.type === 'JSXElement') {
          if (
            !isConfirmPopupDefinitionFile &&
            isUiComponentElement(node, 'Dialog', ctx) &&
            isInlineConfirmDialog(node, ctx)
          ) {
            recipeBreakdown.inlineConfirmDialogRecipe += 1
            recordFinding(
              ctx,
              node,
              'duplicatedRecipes',
              'inlineConfirmDialogRecipe',
              '<Dialog> with <DialogFooter> and >=2 <Button>'
            )
          }
          if (matchesInlineSearchInput(node, ctx) && !hasDescendantMatchingSearchInput(node, ctx)) {
            recipeBreakdown.inlineSearchInputRecipe += 1
            recordFinding(
              ctx,
              node,
              'duplicatedRecipes',
              'inlineSearchInputRecipe',
              'Container with direct <Input> and <Search> icon'
            )
          }
        }
      })
    }
  }

  findings.sort(
    (a, b) =>
      compareCodepoint(a.file, b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      compareCodepoint(a.category, b.category) ||
      compareCodepoint(a.ruleId, b.ruleId) ||
      compareCodepoint(a.detail, b.detail)
  )
  parseErrors.sort((a, b) => compareCodepoint(a.file, b.file) || compareCodepoint(a.message, b.message))

  const sortedRawButtonByScope = sortRecord(rawButtonByScope)
  const sortedUndeclaredByScope = sortRecord(undeclaredUiByScope)
  const sortedUndeclaredBySpecifierByScope: Record<string, Record<string, number>> = {}
  for (const key of Object.keys(undeclaredUiBySpecifierByScope).sort(compareCodepoint)) {
    sortedUndeclaredBySpecifierByScope[key] = sortRecord(undeclaredUiBySpecifierByScope[key])
  }
  const sortedScannedByScope = sortRecord(scannedByScope)

  const rawButtonTotal = Object.values(sortedRawButtonByScope).reduce((sum, n) => sum + n, 0)
  const undeclaredTotal = Object.values(sortedUndeclaredByScope).reduce((sum, n) => sum + n, 0)
  const radixTotal = Object.values(radixByPackage).reduce((sum, n) => sum + n, 0)
  const overlayTotal = dialogOverrides + popoverOverrides + tooltipOverrides
  const recipesTotal = Object.values(recipeBreakdown).reduce((sum, n) => sum + n, 0)
  const scannedTotal = Object.values(sortedScannedByScope).reduce((sum, n) => sum + n, 0)

  const report: AuditReport = {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    scopes,
    declaredUiExports: declaredExports,
    scannedFiles: {
      total: scannedTotal,
      byScope: sortedScannedByScope
    },
    counts: {
      rawButton: {
        total: rawButtonTotal,
        primaryRenderer: sortedRawButtonByScope.renderer ?? 0,
        byScope: sortedRawButtonByScope
      },
      undeclaredUiDeepImport: {
        total: undeclaredTotal,
        primaryRenderer: sortedUndeclaredByScope.renderer ?? 0,
        byScope: sortedUndeclaredByScope,
        bySpecifier: sortRecord(undeclaredUiBySpecifier),
        bySpecifierByScope: sortedUndeclaredBySpecifierByScope
      },
      rendererDirectRadixImport: {
        total: radixTotal,
        byPackage: sortRecord(radixByPackage)
      },
      popupConfirmCall: {
        total: popupConfirm,
        breakdown: {
          popupConfirm,
          showConfirm
        }
      },
      localOverlayOverrides: {
        total: overlayTotal,
        breakdown: {
          dialog: dialogOverrides,
          popover: popoverOverrides,
          tooltip: tooltipOverrides
        }
      },
      duplicatedRecipes: {
        total: recipesTotal,
        breakdown: recipeBreakdown
      }
    },
    parseErrors,
    rules: AUDIT_RULES
  }

  if (includeDetails) {
    report.findings = findings
  }

  return report
}

export function formatAuditReport(report: AuditReport, options: { details?: boolean } = {}): string {
  const lines: string[] = []
  lines.push(`UI Composition Audit (schema v${report.schemaVersion})`)
  lines.push(`Scopes: ${report.scopes.join(', ')}`)
  lines.push(
    `Scanned files: ${report.scannedFiles.total} (${Object.entries(report.scannedFiles.byScope)
      .map(([scope, count]) => `${scope}=${count}`)
      .join(', ')})`
  )
  lines.push(`Declared @cherrystudio/ui exports: ${report.declaredUiExports.length}`)
  lines.push('')
  lines.push('Counts:')
  lines.push(
    `  rawButton: ${report.counts.rawButton.total} (primary renderer=${report.counts.rawButton.primaryRenderer}; ${Object.entries(
      report.counts.rawButton.byScope
    )
      .map(([scope, count]) => `${scope}=${count}`)
      .join(', ')})`
  )
  lines.push(
    `  undeclaredUiDeepImport: ${report.counts.undeclaredUiDeepImport.total} (primary renderer=${report.counts.undeclaredUiDeepImport.primaryRenderer}; ${Object.entries(
      report.counts.undeclaredUiDeepImport.byScope
    )
      .map(([scope, count]) => `${scope}=${count}`)
      .join(', ')})`
  )
  lines.push(`  rendererDirectRadixImport: ${report.counts.rendererDirectRadixImport.total}`)
  lines.push(
    `  popupConfirmCall: ${report.counts.popupConfirmCall.total} (popupConfirm=${report.counts.popupConfirmCall.breakdown.popupConfirm}, showConfirm=${report.counts.popupConfirmCall.breakdown.showConfirm})`
  )
  lines.push(
    `  localOverlayOverrides: ${report.counts.localOverlayOverrides.total} (dialog=${report.counts.localOverlayOverrides.breakdown.dialog}, popover=${report.counts.localOverlayOverrides.breakdown.popover}, tooltip=${report.counts.localOverlayOverrides.breakdown.tooltip})`
  )
  lines.push(`  duplicatedRecipes: ${report.counts.duplicatedRecipes.total}`)
  for (const [key, count] of Object.entries(report.counts.duplicatedRecipes.breakdown)) {
    lines.push(`    ${key}: ${count}`)
  }

  if (report.parseErrors.length > 0) {
    lines.push('')
    lines.push(`Parse errors (${report.parseErrors.length}):`)
    for (const err of report.parseErrors) {
      lines.push(`  ${err.file}: ${err.message}`)
    }
  }

  lines.push('')
  lines.push('Rules:')
  for (const rule of Object.values(report.rules)) {
    lines.push(`  ${rule.id} [${rule.scopes.join(', ')}]: ${rule.criterion}`)
  }

  if (options.details && report.findings) {
    lines.push('')
    lines.push(`Findings (${report.findings.length}):`)
    for (const finding of report.findings) {
      lines.push(
        `  ${finding.file}:${finding.line}:${finding.column} [${finding.category}/${finding.ruleId}] ${finding.detail}`
      )
    }
  }

  return `${lines.join('\n')}\n`
}

function parseCliArgs(argv: readonly string[]): {
  details: boolean
  help: boolean
  json: boolean
  rootDir?: string
  scopes?: string[]
  unknown?: string
} {
  let json = false
  let details = false
  let help = false
  let rootDir: string | undefined
  let scopes: string[] | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      json = true
    } else if (arg === '--details') {
      details = true
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--root' && i + 1 < argv.length) {
      rootDir = argv[i + 1]
      i += 1
    } else if (arg === '--scopes' && i + 1 < argv.length) {
      scopes = argv[i + 1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      i += 1
    } else {
      return { json, details, help, rootDir, scopes, unknown: arg }
    }
  }

  return { json, details, help, rootDir, scopes }
}

const USAGE = 'Usage: tsx scripts/ui-composition-audit.ts [--json] [--details] [--root <dir>] [--scopes <a,b>]\n'

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  options: RunCliOptions = {}
): Promise<number> {
  const cwd = options.cwd ?? process.cwd()
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr

  const parsed = parseCliArgs(argv)
  if (parsed.help) {
    stdout.write(USAGE)
    return 0
  }
  if (parsed.unknown) {
    stderr.write(`Unknown argument: ${parsed.unknown}\n${USAGE}`)
    return 1
  }

  const rootDir = parsed.rootDir ? path.resolve(cwd, parsed.rootDir) : cwd
  const report = await auditUiCompositionInternal({ rootDir, scopes: parsed.scopes }, parsed.details)

  if (parsed.json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    stdout.write(formatAuditReport(report, { details: parsed.details }))
  }

  return 0
}

const currentFile = fileURLToPath(import.meta.url)
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  void runCli()
    .then((exitCode) => {
      process.exitCode = exitCode
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    })
}
