import { parse } from '@babel/parser'

type Program = ReturnType<typeof parse>['program']
type Statement = Program['body'][number]
type NamedExport = Extract<Statement, { type: 'ExportNamedDeclaration' }>
type VariableDeclaration = Extract<NamedExport['declaration'], { type: 'VariableDeclaration' }>
type Expression = NonNullable<VariableDeclaration['declarations'][number]['init']>
type ObjectExpression = Extract<Expression, { type: 'ObjectExpression' }>
type ObjectMember = ObjectExpression['properties'][number]
type Value = Expression | Extract<ObjectMember, { type: 'ObjectProperty' }>['value']
type JSXElement = Extract<Expression, { type: 'JSXElement' }>
type StatementBlock = Extract<Statement, { type: 'BlockStatement' }>
type FunctionDeclaration = Extract<Statement, { type: 'FunctionDeclaration' }>
type AddLink = (rel: string, href: string) => void

const MAX_AST_DEPTH = 128

function literal(node: unknown): string | undefined {
  if (isNode(node) && node.type === 'StringLiteral' && 'value' in node && typeof node.value === 'string')
    return node.value
  return undefined
}

function unwrap(node: Value | undefined) {
  while (node?.type === 'TSAsExpression' || node?.type === 'TSSatisfiesExpression') node = node.expression
  return node
}

function member(node: Value | undefined, name: string) {
  const object = unwrap(node)
  if (object?.type !== 'ObjectExpression') return undefined
  let result: Exclude<ObjectMember, { type: 'SpreadElement' }> | undefined
  for (const property of object.properties) {
    if (property.type === 'SpreadElement' || property.computed) return undefined
    const key = property.key.type === 'Identifier' ? property.key.name : literal(property.key)
    if (key !== name) continue
    if (result) return undefined
    result = property
  }
  return result
}

function value(object: Value | undefined, name: string): Value | undefined {
  const property = member(object, name)
  return property?.type === 'ObjectProperty' ? property.value : undefined
}

function returned(block: StatementBlock): Expression | undefined {
  const [statement] = block.body
  return block.body.length === 1 && statement?.type === 'ReturnStatement'
    ? (statement.argument ?? undefined)
    : undefined
}

function functionResult(
  property: Value | FunctionDeclaration | Exclude<ObjectMember, { type: 'SpreadElement' }> | undefined
): Expression | undefined {
  if (property?.type === 'FunctionDeclaration') return returned(property.body)
  if (property?.type === 'ObjectMethod') return property.kind === 'method' ? returned(property.body) : undefined
  const node = unwrap(property?.type === 'ObjectProperty' ? property.value : property)
  if (node?.type !== 'ArrowFunctionExpression' && node?.type !== 'FunctionExpression') return undefined
  return node.body.type === 'BlockStatement' ? returned(node.body) : node.body
}

function literalLinks(links: Value | undefined, add: AddLink) {
  const node = unwrap(links)
  if (node?.type !== 'ArrayExpression') return
  for (const entry of node.elements) {
    if (entry?.type !== 'ObjectExpression') continue
    const rel = literal(value(entry, 'rel'))
    const href = literal(value(entry, 'href'))
    if (rel && href) add(rel, href)
  }
}

function nextIcons(icons: Value | undefined, add: AddLink) {
  const node = unwrap(icons)
  function addIcons(rel: string, candidate: Value | undefined) {
    const icons = unwrap(candidate)
    const entries = icons?.type === 'ArrayExpression' ? icons.elements : [icons]
    for (const item of entries) {
      if (!item || item.type === 'SpreadElement') continue
      const href = literal(item) ?? literal(value(item, 'url'))
      if (href) add(rel, href)
    }
  }
  if (node?.type === 'ObjectExpression') {
    addIcons('icon', value(node, 'icon'))
    addIcons('apple-touch-icon', value(node, 'apple'))
    return
  }
  addIcons('icon', node)
}

function tanStackSources(program: Program) {
  const names = new Map<string, 'direct' | 'context'>()
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || statement.source.value !== '@tanstack/react-router') continue
    for (const item of statement.specifiers) {
      if (item.type !== 'ImportSpecifier') continue
      const name = item.imported.type === 'Identifier' ? item.imported.name : item.imported.value
      if (name === 'createRootRoute') names.set(item.local.name, 'direct')
      if (name === 'createRootRouteWithContext') names.set(item.local.name, 'context')
    }
  }
  return names
}

function tanStackOptions(node: Expression | undefined, imports: ReturnType<typeof tanStackSources>) {
  if (node?.type !== 'CallExpression') return
  const target = node.callee
  const recognized =
    (target.type === 'Identifier' && imports.get(target.name) === 'direct') ||
    (target.type === 'CallExpression' &&
      target.callee.type === 'Identifier' &&
      imports.get(target.callee.name) === 'context')
  if (!recognized) return
  const [options] = node.arguments
  return options?.type === 'ObjectExpression' ? options : undefined
}

function components(program: Program) {
  const bodies = new Map<string, Expression | undefined>()
  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    if (declaration?.type === 'FunctionDeclaration' && declaration.id) {
      bodies.set(declaration.id.name, returned(declaration.body))
    }
    if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue
    for (const { id, init } of declaration.declarations) {
      if (id.type === 'Identifier') bodies.set(id.name, functionResult(init ?? undefined))
    }
  }
  return bodies
}

function declaredAttributes(element: JSXElement['openingElement']) {
  const attrs = new Map<string, string>()
  for (const attribute of element.attributes) {
    if (attribute.type !== 'JSXAttribute' || attribute.name.type !== 'JSXIdentifier') return undefined
    const { name } = attribute.name
    if (name !== 'rel' && name !== 'href') continue
    if (attrs.has(name)) return undefined
    const attr = attribute.value
    const text = literal(attr?.type === 'JSXExpressionContainer' ? attr.expression : attr)
    if (!text) return undefined
    attrs.set(name, text)
  }
  return attrs
}

function isNode(node: unknown): node is { type: string } {
  return !!node && typeof node === 'object' && 'type' in node && typeof node.type === 'string'
}

function jsxLinks(expression: Value | undefined, add: AddLink, inert: ReadonlySet<string>, depth = 0) {
  const node = unwrap(expression)
  if (node?.type !== 'JSXElement' && node?.type !== 'JSXFragment') return
  if (depth > MAX_AST_DEPTH) throw new Error('Unsupported icon declaration depth')
  if (node.type === 'JSXElement') {
    const { openingElement } = node
    const name = openingElement.name.type === 'JSXIdentifier' ? openingElement.name.name : ''
    if (inert.has(name)) return
    if (
      name === 'base' &&
      openingElement.attributes.some((attr) => {
        return attr.type === 'JSXSpreadAttribute' || (attr.name.type === 'JSXIdentifier' && attr.name.name === 'href')
      })
    )
      throw new Error('Unsupported icon document base')
    if (name === 'link') {
      const attrs = declaredAttributes(openingElement)
      const rel = attrs?.get('rel')
      const href = attrs?.get('href')
      if (rel && href) add(rel, href)
    }
  }
  // Descend through literal children only. Expressions such as callbacks and conditions have no static result.
  for (const child of node.children) {
    if (child.type === 'JSXElement' || child.type === 'JSXFragment') jsxLinks(child, add, inert, depth + 1)
    if (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression') {
      jsxLinks(child.expression, add, inert, depth + 1)
    }
  }
}

export function readSourceLinks(
  source: string,
  kind: 'tanstack' | 'root' | 'next',
  inert: ReadonlySet<string>
): [string, string][] {
  try {
    const { program } = parse(source, { sourceType: 'module', plugins: ['typescript', 'jsx'], attachComment: false })
    const links: [string, string][] = []
    const add: AddLink = (rel, href) => links.push([rel, href])
    const bodies = components(program)
    function addComponent(node: Value | FunctionDeclaration | undefined) {
      const result = node?.type === 'Identifier' ? bodies.get(node.name) : functionResult(node)
      jsxLinks(result, add, inert)
    }
    const imports = kind === 'tanstack' ? tanStackSources(program) : undefined
    for (const statement of program.body) {
      if (kind !== 'tanstack' && statement.type === 'ExportDefaultDeclaration') {
        const { declaration } = statement
        if (
          declaration.type === 'FunctionDeclaration' ||
          declaration.type === 'Identifier' ||
          declaration.type === 'ArrowFunctionExpression' ||
          declaration.type === 'FunctionExpression'
        )
          addComponent(declaration)
      }
      if (statement.type !== 'ExportNamedDeclaration') continue
      const declaration = statement.declaration
      if (kind === 'root' && declaration?.type === 'FunctionDeclaration') {
        if (declaration.id?.name === 'links') literalLinks(returned(declaration.body), add)
        if (declaration.id?.name === 'Layout') addComponent(declaration)
      }
      if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue
      for (const { id, init } of declaration.declarations) {
        if (id.type !== 'Identifier') continue
        if (kind === 'root' && id.name === 'links') literalLinks(functionResult(init ?? undefined), add)
        if (kind === 'next' && id.name === 'metadata') nextIcons(value(init ?? undefined, 'icons'), add)
        if (kind === 'root' && id.name === 'Layout') addComponent(init ?? undefined)
        if (imports && id.name === 'Route') {
          const options = tanStackOptions(init ?? undefined, imports)
          literalLinks(value(functionResult(member(options, 'head')), 'links'), add)
          addComponent(value(options, 'component'))
          addComponent(value(options, 'shellComponent'))
        }
      }
    }
    return links
  } catch {
    return []
  }
}
