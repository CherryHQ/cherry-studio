import path from 'node:path'

function definition(context, node) {
  let scope = context.sourceCode.getScope(node)
  while (scope) {
    const variable = scope.set.get(node.name)
    if (variable) return variable.defs.length === 1 ? variable.defs[0] : undefined
    scope = scope.upper
  }
}

function resolvedImport(context, jsxName) {
  if (!jsxName) return undefined
  const identifier = jsxName.type === 'JSXMemberExpression' ? jsxName.object : jsxName
  if (identifier.type !== 'JSXIdentifier') return undefined
  const def = definition(context, identifier)
  if (def?.type !== 'ImportBinding') return undefined
  const source = def.parent.source.value
  const exportedName =
    jsxName.type === 'JSXMemberExpression'
      ? def.node.type === 'ImportNamespaceSpecifier'
        ? jsxName.property.name
        : undefined
      : def.node.type === 'ImportSpecifier'
        ? def.node.imported.name
        : undefined
  if (!exportedName) return undefined
  return { source, exportedName }
}

function resolveRelativeImport(context, source) {
  const normalizedFilename = context.filename.replaceAll('\\', '/')
  const normalizedSource = source.replaceAll('\\', '/')
  return path.posix.resolve(path.posix.dirname(normalizedFilename), normalizedSource).replace(/\.(tsx?|jsx?)$/, '')
}

function isUiSource(context, source) {
  if (/^@cherrystudio\/ui(?:\/components(?:\/(?:primitives|composites)(?:\/[^/]+)?)?)?$/.test(source)) return true
  if (!source.startsWith('.')) return false
  return resolveRelativeImport(context, source).includes('/packages/ui/src/components/')
}

function isSettingsPrimitivesSource(context, source) {
  if (source === '@renderer/components/SettingsPrimitives') return true
  if (!source.startsWith('.')) return false
  return resolveRelativeImport(context, source).endsWith('/src/renderer/components/SettingsPrimitives')
}

function uiComponentName(context, jsxName) {
  const binding = resolvedImport(context, jsxName)
  if (!binding || !isUiSource(context, binding.source)) return undefined
  return binding.exportedName
}

function settingsComponentName(context, jsxName) {
  const binding = resolvedImport(context, jsxName)
  if (!binding || !isSettingsPrimitivesSource(context, binding.source)) return undefined
  return binding.exportedName
}

function hasAncestor(node, predicate) {
  let current = node.parent
  while (current) {
    if (current.type === 'JSXElement' && predicate(current)) return true
    current = current.parent
  }
  return false
}

const noPopoverMenu = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      popoverMenu:
        'Do not compose floating menus with <PopoverContent> + <{{component}}>. Use <DropdownMenu> (<DropdownMenuItem>, <DropdownMenuRadioGroup>, or <DropdownMenuCheckboxItem>) from @cherrystudio/ui for native ARIA roles, keyboard navigation, and shared menu styling.'
    }
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        const name = uiComponentName(context, node.name)
        if (name !== 'MenuList' && name !== 'MenuItem') return
        const insidePopover = hasAncestor(
          node.parent,
          (el) => uiComponentName(context, el.openingElement.name) === 'PopoverContent'
        )
        if (!insidePopover) return
        context.report({
          node,
          messageId: 'popoverMenu',
          data: { component: name }
        })
      }
    }
  }
}

const noHeaderInSettingGroup = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      headerInGroup:
        'Do not nest <SettingsPageHeader> inside <SettingGroup>. Render <SettingsPageHeader> directly inside <SettingsContentColumn> above the first card.'
    }
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (settingsComponentName(context, node.name) !== 'SettingsPageHeader') return
        const insideGroup = hasAncestor(
          node.parent,
          (el) => settingsComponentName(context, el.openingElement.name) === 'SettingGroup'
        )
        if (!insideGroup) return
        context.report({ node, messageId: 'headerInGroup' })
      }
    }
  }
}

function hasTruthyInsetProp(openingElement) {
  return openingElement.attributes.some((attr) => {
    if (attr.type !== 'JSXAttribute' || attr.name.name !== 'inset') return false
    if (attr.value === null) return true
    if (attr.value.type === 'JSXExpressionContainer') {
      const expr = attr.value.expression
      if (expr.type === 'Literal') return Boolean(expr.value)
      return true
    }
    return false
  })
}

function hasLeadingIconChild(element) {
  const nonEmptyChildren = element.children.filter((child) => !(child.type === 'JSXText' && child.value.trim() === ''))
  const first = nonEmptyChildren[0]
  if (!first) return false
  if (first.type === 'JSXElement') {
    const tag = first.openingElement.name
    if (tag.type === 'JSXIdentifier') {
      return /^[A-Z]/.test(tag.name) || tag.name === 'svg'
    }
    return true
  }
  return false
}

function collectDropdownSurfaceItems(context, node, out) {
  if (!node) return
  if (node.type === 'JSXElement') {
    const name = uiComponentName(context, node.openingElement.name)
    if (name === 'DropdownMenuSubContent' || name === 'DropdownMenuContent') return
    if (name === 'DropdownMenuCheckboxItem' || name === 'DropdownMenuRadioItem') {
      out.hasIndicatorItems = true
      return
    }
    if (name === 'DropdownMenuSubTrigger' || name === 'DropdownMenuItem') {
      out.plainItems.push({ node, name })
      return
    }
    for (const child of node.children) collectDropdownSurfaceItems(context, child, out)
    return
  }
  if (node.type === 'JSXFragment') {
    for (const child of node.children) collectDropdownSurfaceItems(context, child, out)
    return
  }
  if (node.type === 'JSXExpressionContainer') {
    collectDropdownSurfaceItems(context, node.expression, out)
    return
  }
  if (node.type === 'ConditionalExpression') {
    collectDropdownSurfaceItems(context, node.consequent, out)
    collectDropdownSurfaceItems(context, node.alternate, out)
    return
  }
  if (node.type === 'LogicalExpression') {
    collectDropdownSurfaceItems(context, node.left, out)
    collectDropdownSurfaceItems(context, node.right, out)
    return
  }
  if (node.type === 'CallExpression') {
    for (const arg of node.arguments) {
      if (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') {
        collectDropdownSurfaceItems(context, arg.body, out)
      }
    }
    return
  }
  if (node.type === 'BlockStatement') {
    for (const stmt of node.body) {
      if (stmt.type === 'ReturnStatement') collectDropdownSurfaceItems(context, stmt.argument, out)
    }
  }
}

const dropdownConsistentInset = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      missingInset:
        '<{{component}}> is in the same menu surface as checkbox/radio items and is missing `inset`. Add `inset` so its label aligns with the indicator gutter.'
    }
  },
  create(context) {
    return {
      JSXElement(node) {
        const surfaceName = uiComponentName(context, node.openingElement.name)
        if (surfaceName !== 'DropdownMenuContent' && surfaceName !== 'DropdownMenuSubContent') return
        const collected = { hasIndicatorItems: false, plainItems: [] }
        for (const child of node.children) collectDropdownSurfaceItems(context, child, collected)
        if (!collected.hasIndicatorItems) return
        for (const { node: itemNode, name } of collected.plainItems) {
          if (hasTruthyInsetProp(itemNode.openingElement) || hasLeadingIconChild(itemNode)) continue
          context.report({
            node: itemNode.openingElement,
            messageId: 'missingInset',
            data: { component: name }
          })
        }
      }
    }
  }
}

export default {
  meta: { name: 'cherry-ui' },
  rules: {
    'no-popover-menu': noPopoverMenu,
    'no-header-in-setting-group': noHeaderInSettingGroup,
    'dropdown-consistent-inset': dropdownConsistentInset
  }
}
