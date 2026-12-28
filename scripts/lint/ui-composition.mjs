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
  if (jsxName.type === 'JSXIdentifier' && /^[a-z]/.test(jsxName.name)) return undefined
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

function hasIconDimensions(element, selector = '') {
  const attributes = element.attributes.filter((attr) => attr.type === 'JSXAttribute')
  const prop = (name) => attributes.find((attr) => attr.name.name === name)
  if (!selector) {
    if (prop('size') || (prop('width') && prop('height'))) return true
    const style = prop('style')?.value?.expression
    if (style?.type === 'ObjectExpression') {
      const keys = style.properties.map((item) => item.key?.name)
      if (keys.includes('width') && keys.includes('height')) return true
    }
  }
  return extractTokenBranches(prop('className')?.value).every((branch) => {
    const has = (prefix) =>
      branch.some(({ token }) => token.startsWith(selector + prefix) || token.startsWith(selector + '!' + prefix))
    return has('size-') || (has('w-') && has('h-'))
  })
}

const explicitNestedButtonIconSize = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      missingSize:
        'Button sizes only direct SVG children. Set the nested Lucide icon size explicitly or size it from its wrapper.'
    }
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (resolvedImport(context, node.name)?.source !== 'lucide-react') return
        let wrappers = 0
        for (let parent = node.parent.parent; parent; parent = parent.parent) {
          if (parent.type === 'JSXAttribute') return
          if (parent.type !== 'JSXElement') continue
          const element = parent.openingElement
          const name = uiComponentName(context, element.name)
          if (name === 'Button' || name === 'InputGroupButton') {
            const slotted = element.attributes.some(
              (attr) => attr.name?.name === 'asChild' && attr.value?.expression?.value !== false
            )
            if (wrappers <= (slotted ? 1 : 0) || hasIconDimensions(node)) return
            if (!hasIconDimensions(element, '[&_svg]:')) context.report({ node, messageId: 'missingSize' })
            return
          }
          if (hasIconDimensions(element, '[&_svg]:') || (!wrappers && hasIconDimensions(element, '[&>svg]:'))) return
          // Only intrinsic elements guarantee an extra DOM level. A component may return a fragment or a slot.
          if (element.name.type === 'JSXIdentifier' && /^[a-z]/.test(element.name.name)) wrappers++
        }
      }
    }
  }
}

const noHandwrittenMenuRow = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      menuRow:
        'Use MenuList and MenuItem from @cherrystudio/ui for selectable list rows. Set active on MenuItem and preserve the accessible selection state.'
    }
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.name !== 'button') return
        const attributes = node.attributes.filter((attr) => attr.type === 'JSXAttribute')
        if (attributes.some((attr) => attr.name.name === 'role')) return
        if (
          !attributes.some((attr) =>
            ['aria-pressed', 'aria-current', 'data-active', 'data-selected'].includes(attr.name.name)
          )
        )
          return
        const classes = attributes.find((attr) => attr.name.name === 'className')
        if (!extractTokenBranches(classes?.value).some((branch) => branch.some(({ token }) => token === 'w-full')))
          return
        const inList = hasAncestor(
          node.parent,
          ({ openingElement }) =>
            openingElement.name.name === 'li' ||
            openingElement.attributes.some(
              (attr) =>
                attr.type === 'JSXAttribute' &&
                attr.name.name === 'role' &&
                ['list', 'listitem'].includes(attr.value?.value ?? attr.value?.expression?.value)
            ) ||
            uiComponentName(context, openingElement.name) === 'MenuList'
        )
        if (inList) context.report({ node, messageId: 'menuRow' })
      }
    }
  }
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

function splitTailwindVariants(token) {
  const parts = []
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

const NON_COLOR_BG_RE =
  /^bg-(?:none|auto|cover|contain|fixed|local|scroll|repeat(?:-[xy]|-round|-space)?|no-repeat|clip-|origin-|blend-|top|bottom|left|right|center|gradient-|linear-|radial-|conic-|\[(?:url|length|position):)/
const NON_COLOR_TEXT_RE =
  /^text-(?:(?:2|3|4|5|6|7|8|9)?xl|xs|sm|base|lg|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|shadow-|\[(?:length:|\d|\.\d|calc\())/
const NON_COLOR_BORDER_RE =
  /^border-(?:0|1|2|4|8|px|solid|dashed|dotted|double|hidden|none|collapse|separate|spacing|t|r|b|l|x|y|s|e)(?:$|[-/])|^border-\[(?:length:|\d|\.\d)/
const NON_COLOR_RING_RE = /^ring-(?:0|1|2|4|8|inset|offset)(?:$|-)|^ring-\[(?:length:|\d|\.\d)/
const NON_COLOR_STROKE_RE = /^stroke-(?:0|1|2)(?:$|-)|^stroke-\[(?:length:|\d|\.\d)/

function getColorPropertySlot(rawUtility) {
  const utility = rawUtility.replace(/^!|!$/g, '')
  if (utility.startsWith('bg-') && !NON_COLOR_BG_RE.test(utility)) return 'bg-color'
  if (utility.startsWith('text-') && !NON_COLOR_TEXT_RE.test(utility)) return 'text-color'
  if (utility.startsWith('border-') && !NON_COLOR_BORDER_RE.test(utility)) return 'border-color'
  if (utility.startsWith('ring-') && !NON_COLOR_RING_RE.test(utility)) return 'ring-color'
  if (utility.startsWith('fill-')) return 'fill-color'
  if (utility.startsWith('stroke-') && !NON_COLOR_STROKE_RE.test(utility)) return 'stroke-color'
  return undefined
}

const STATE_VARIANT_RE =
  /^(?:(?:group|peer)-)?(?:hover|focus|focus-visible|focus-within|active|checked|disabled|enabled|indeterminate|invalid|valid|selected|open|closed|visited|placeholder-shown|read-only|required|data-\[.*\]|aria-\[.*\]|aria-(?:checked|disabled|expanded|hidden|invalid|pressed|readonly|required|selected))$/

const NON_SELF_VARIANT_RE =
  /^(?:\*|\*\*|before|after|file|placeholder|selection|marker|backdrop|first-line|first-letter|\[)/

function isStateVariant(variant) {
  return STATE_VARIANT_RE.test(variant)
}

function isNonSelfVariant(variant) {
  return NON_SELF_VARIANT_RE.test(variant)
}

function isImportantUtility(utility) {
  return utility.startsWith('!') || utility.endsWith('!')
}

function tokenizeClassString(str) {
  return str
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
}

// Returns an array of mutually-exclusive token lists (each entry is { token, node }).
function extractTokenBranches(node, maxBranches = 8) {
  if (!node) return [[]]
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return [tokenizeClassString(node.value).map((token) => ({ token, node }))]
  }
  if (node.type === 'TemplateLiteral') {
    const tokens = node.quasis.flatMap((quasi) =>
      tokenizeClassString(quasi.value.cooked ?? '').map((token) => ({ token, node: quasi }))
    )
    return [tokens]
  }
  if (node.type === 'ArrayExpression') {
    return combineBranches(
      node.elements.map((el) => extractTokenBranches(el, maxBranches)),
      maxBranches
    )
  }
  if (node.type === 'CallExpression') {
    const calleeName = node.callee.type === 'Identifier' ? node.callee.name : undefined
    if (calleeName === 'cn' || calleeName === 'clsx' || calleeName === 'twMerge') {
      return combineBranches(
        node.arguments.map((arg) => extractTokenBranches(arg, maxBranches)),
        maxBranches
      )
    }
    return [[]]
  }
  if (node.type === 'LogicalExpression') {
    if (node.operator === '&&') return extractTokenBranches(node.right, maxBranches)
    return [[]]
  }
  if (node.type === 'ConditionalExpression') {
    const left = extractTokenBranches(node.consequent, maxBranches)
    const right = extractTokenBranches(node.alternate, maxBranches)
    return [...left, ...right].slice(0, maxBranches)
  }
  if (node.type === 'JSXExpressionContainer') {
    return extractTokenBranches(node.expression, maxBranches)
  }
  return [[]]
}

function combineBranches(groups, maxBranches) {
  let acc = [[]]
  for (const group of groups) {
    if (!group.length || (group.length === 1 && group[0].length === 0)) continue
    const next = []
    for (const prefix of acc) {
      for (const suffix of group) {
        next.push([...prefix, ...suffix])
        if (next.length >= maxBranches) break
      }
      if (next.length >= maxBranches) break
    }
    acc = next
  }
  return acc
}

function checkDarkVariantShadowing(context, tokenEntries, reportedKeys) {
  const bareDarkBySlot = new Map()
  const darkStateKeysBySlot = new Map()
  const stateEntries = []

  for (const entry of tokenEntries) {
    const { variants, utility } = splitTailwindVariants(entry.token)
    if (variants.some(isNonSelfVariant)) continue
    const slot = getColorPropertySlot(utility)
    if (!slot) continue

    if (variants.length === 1 && variants[0] === 'dark') {
      bareDarkBySlot.set(slot, { ...entry, utility })
      continue
    }

    const hasDark = variants.includes('dark')
    const nonDarkVariants = variants.filter((v) => v !== 'dark')
    if (!nonDarkVariants.some(isStateVariant)) continue
    const stateKey = [...nonDarkVariants].sort().join(':')

    if (hasDark) {
      let set = darkStateKeysBySlot.get(slot)
      if (!set) {
        set = new Set()
        darkStateKeysBySlot.set(slot, set)
      }
      set.add(stateKey)
    } else if (!isImportantUtility(utility)) {
      stateEntries.push({ entry, slot, stateKey, utility })
    }
  }

  for (const { entry, slot, stateKey, utility } of stateEntries) {
    const darkEntry = bareDarkBySlot.get(slot)
    if (!darkEntry) continue
    if (darkEntry.utility === utility) continue
    if (darkStateKeysBySlot.get(slot)?.has(stateKey)) continue
    const reportKey = `${entry.node.range?.[0] ?? 0}:${darkEntry.token}:${entry.token}`
    if (reportedKeys.has(reportKey)) continue
    reportedKeys.add(reportKey)
    context.report({
      node: entry.node,
      messageId: 'darkShadowing',
      data: {
        darkClass: darkEntry.token,
        stateClass: entry.token
      }
    })
  }
}

const noDarkVariantShadowing = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      darkShadowing:
        '`{{darkClass}}` shadows `{{stateClass}}` in dark mode because `@custom-variant dark (&:is(.dark *))` has equal specificity and later cascade order. Add a paired `dark:` state override, scope the dark base to the mutually exclusive state (e.g. `dark:data-[state=off]:...`), or use a semantic token.'
    }
  },
  create(context) {
    const reportedKeys = new Set()

    return {
      JSXAttribute(node) {
        if (node.name.type !== 'JSXIdentifier' || node.name.name !== 'className' || !node.value) return
        const branches = extractTokenBranches(node.value)
        for (const branch of branches) {
          checkDarkVariantShadowing(context, branch, reportedKeys)
        }
      },
      CallExpression(node) {
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'cva') return
        const [baseArg, configArg] = node.arguments
        const baseBranches = extractTokenBranches(baseArg)
        if (!configArg || configArg.type !== 'ObjectExpression') {
          for (const branch of baseBranches) checkDarkVariantShadowing(context, branch, reportedKeys)
          return
        }

        let checkedVariant = false
        for (const prop of configArg.properties) {
          if (prop.type !== 'Property' || prop.key.type !== 'Identifier') continue
          if (prop.key.name === 'variants' && prop.value.type === 'ObjectExpression') {
            for (const variantGroup of prop.value.properties) {
              if (variantGroup.type !== 'Property' || variantGroup.value.type !== 'ObjectExpression') continue
              for (const option of variantGroup.value.properties) {
                if (option.type !== 'Property') continue
                checkedVariant = true
                const optionBranches = extractTokenBranches(option.value)
                for (const combined of combineBranches([baseBranches, optionBranches], 8)) {
                  checkDarkVariantShadowing(context, combined, reportedKeys)
                }
              }
            }
          }
          if (prop.key.name === 'compoundVariants' && prop.value.type === 'ArrayExpression') {
            for (const item of prop.value.elements) {
              if (!item || item.type !== 'ObjectExpression') continue
              const classProp = item.properties.find(
                (p) =>
                  p.type === 'Property' &&
                  p.key.type === 'Identifier' &&
                  (p.key.name === 'class' || p.key.name === 'className')
              )
              if (!classProp || classProp.type !== 'Property') continue
              const compoundBranches = extractTokenBranches(classProp.value)
              for (const combined of combineBranches([baseBranches, compoundBranches], 8)) {
                checkDarkVariantShadowing(context, combined, reportedKeys)
              }
            }
          }
        }

        if (!checkedVariant) {
          for (const branch of baseBranches) checkDarkVariantShadowing(context, branch, reportedKeys)
        }
      }
    }
  }
}

function getJsxAttr(openingElement, name) {
  return openingElement.attributes.find((attr) => attr.type === 'JSXAttribute' && attr.name?.name === name)
}

function isTruthyJsxBoolProp(openingElement, name) {
  const attr = getJsxAttr(openingElement, name)
  if (!attr) return false
  if (attr.value === null) return true
  if (attr.value.type === 'JSXExpressionContainer') {
    const expr = attr.value.expression
    if (expr.type === 'Literal') return Boolean(expr.value)
    return true
  }
  return false
}

function getUnscopedUtilities(valueNode) {
  if (!valueNode) return []
  const utilities = []
  for (const branch of extractTokenBranches(valueNode)) {
    for (const { token } of branch) {
      const { variants, utility } = splitTailwindVariants(token)
      if (variants.length === 0) utilities.push(utility.replace(/^!|!$/g, ''))
    }
  }
  return utilities
}

function getTooltipPlaceholderValue(openingElement) {
  const classNamesAttr = getJsxAttr(openingElement, 'classNames')
  const expr = classNamesAttr?.value?.type === 'JSXExpressionContainer' ? classNamesAttr.value.expression : undefined
  if (expr?.type !== 'ObjectExpression') return undefined
  const prop = expr.properties.find(
    (p) =>
      p.type === 'Property' &&
      !p.computed &&
      ((p.key.type === 'Identifier' && p.key.name === 'placeholder') ||
        (p.key.type === 'Literal' && p.key.value === 'placeholder'))
  )
  return prop?.type === 'Property' ? prop.value : undefined
}

function getStyleDisplayValue(openingElement) {
  const styleAttr = getJsxAttr(openingElement, 'style')
  const expr = styleAttr?.value?.type === 'JSXExpressionContainer' ? styleAttr.value.expression : undefined
  if (expr?.type !== 'ObjectExpression') return undefined
  const prop = expr.properties.find(
    (p) =>
      p.type === 'Property' &&
      !p.computed &&
      ((p.key.type === 'Identifier' && p.key.name === 'display') ||
        (p.key.type === 'Literal' && p.key.value === 'display'))
  )
  return prop?.type === 'Property' && prop.value.type === 'Literal' && typeof prop.value.value === 'string'
    ? prop.value.value
    : undefined
}

function isFlexLikeParent(context, jsxElement) {
  if (!jsxElement || jsxElement.type !== 'JSXElement') return false
  const opening = jsxElement.openingElement
  const uiName = uiComponentName(context, opening.name)
  if (uiName === 'Flex') return true
  if (uiName === 'Tooltip' && !isTruthyJsxBoolProp(opening, 'asChild')) return true
  const display = getStyleDisplayValue(opening)
  if (display === 'flex' || display === 'inline-flex') return true
  const utilities = getUnscopedUtilities(getJsxAttr(opening, 'className')?.value)
  return utilities.includes('flex') || utilities.includes('inline-flex')
}

function isHorizontalFlexContainer(context, jsxElement) {
  if (!jsxElement || jsxElement.type !== 'JSXElement') return false
  const opening = jsxElement.openingElement
  const uiName = uiComponentName(context, opening.name)
  if (uiName === 'Flex') {
    const dir = getJsxAttr(opening, 'direction')?.value
    if (dir?.type === 'Literal' && (dir.value === 'column' || dir.value === 'column-reverse')) return false
    const utilities = getUnscopedUtilities(getJsxAttr(opening, 'className')?.value)
    return !utilities.includes('flex-col') && !utilities.includes('flex-col-reverse')
  }
  const display = getStyleDisplayValue(opening)
  const utilities = getUnscopedUtilities(getJsxAttr(opening, 'className')?.value)
  const isFlex =
    display === 'flex' || display === 'inline-flex' || utilities.includes('flex') || utilities.includes('inline-flex')
  if (!isFlex) return false
  return !utilities.includes('flex-col') && !utilities.includes('flex-col-reverse')
}

function exprMayBeJsx(node) {
  if (!node) return false
  if (node.type === 'JSXElement' || node.type === 'JSXFragment') return true
  if (
    node.type === 'ParenthesizedExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSNonNullExpression'
  ) {
    return exprMayBeJsx(node.expression)
  }
  if (node.type === 'ConditionalExpression') return exprMayBeJsx(node.consequent) || exprMayBeJsx(node.alternate)
  if (node.type === 'LogicalExpression') {
    return node.operator === '&&' ? exprMayBeJsx(node.right) : exprMayBeJsx(node.left) || exprMayBeJsx(node.right)
  }
  return false
}

function collectDirectJsxElements(context, node, out, jsxVarNames, seen = new Set()) {
  if (!node) return false
  if (node.type === 'JSXElement') {
    out.push(node)
    return true
  }
  if (node.type === 'JSXFragment') {
    let found = false
    for (const child of node.children) {
      if (child.type === 'JSXText' && child.value.trim() === '') continue
      if (collectDirectJsxElements(context, child, out, jsxVarNames, seen)) found = true
    }
    return found
  }
  if (node.type === 'JSXExpressionContainer') {
    return collectDirectJsxElements(context, node.expression, out, jsxVarNames, seen)
  }
  if (node.type === 'ConditionalExpression') {
    const a = collectDirectJsxElements(context, node.consequent, out, jsxVarNames, seen)
    const b = collectDirectJsxElements(context, node.alternate, out, jsxVarNames, seen)
    return a || b
  }
  if (node.type === 'LogicalExpression') {
    if (node.operator === '&&') return collectDirectJsxElements(context, node.right, out, jsxVarNames, seen)
    const a = collectDirectJsxElements(context, node.left, out, jsxVarNames, seen)
    const b = collectDirectJsxElements(context, node.right, out, jsxVarNames, seen)
    return a || b
  }
  if (
    node.type === 'ParenthesizedExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSNonNullExpression'
  ) {
    return collectDirectJsxElements(context, node.expression, out, jsxVarNames, seen)
  }
  if (node.type === 'Identifier' && jsxVarNames.has(node.name)) {
    const def = definition(context, node)
    if (def?.type === 'Variable' && def.node.init && !seen.has(def.node)) {
      seen.add(def.node)
      return collectDirectJsxElements(context, def.node.init, out, jsxVarNames, seen)
    }
  }
  return false
}

function hasNonWhitespaceJsxText(jsxElement) {
  for (const child of jsxElement.children) {
    if (child.type === 'JSXText' && child.value.trim() !== '') return true
  }
  return false
}

function inspectWrapperChildren(context, jsxElement, jsxVarNames) {
  let hasNonElementContent = false
  const elements = []
  for (const child of jsxElement.children) {
    if (child.type === 'JSXText') {
      if (child.value.trim() !== '') hasNonElementContent = true
      continue
    }
    if (child.type === 'JSXEmptyExpression') continue
    if (child.type === 'JSXExpressionContainer' && child.expression.type === 'JSXEmptyExpression') continue
    const before = elements.length
    collectDirectJsxElements(context, child, elements, jsxVarNames)
    if (elements.length === before) hasNonElementContent = true
  }
  return { elements, hasNonElementContent }
}

function isInlineBoxElement(jsxElement) {
  const opening = jsxElement.openingElement
  const display = getStyleDisplayValue(opening)
  if (display === 'inline-flex' || display === 'inline-block') return true
  const classAttr = getJsxAttr(opening, 'className')
  if (!classAttr?.value) return false
  if (
    classAttr.value.type === 'Literal' &&
    typeof classAttr.value.value === 'string' &&
    !classAttr.value.value.includes('inline-')
  ) {
    return false
  }
  const utilities = getUnscopedUtilities(classAttr.value)
  return utilities.includes('inline-flex') || utilities.includes('inline-block')
}

const noBareSpanElementWrapper = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      bareSpan:
        'Avoid wrapping JSX elements in an unstyled <span> inside a flex container or non-asChild <Tooltip>. The <span> creates an inline formatting context with an inherited line-height strut that shifts inline-flex/icon children vertically. Remove the <span> or give it `inline-flex items-center`.'
    }
  },
  create(context) {
    const jsxVarNames = new Set()
    const candidates = []

    return {
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier' && exprMayBeJsx(node.init)) {
          jsxVarNames.add(node.id.name)
        }
      },
      JSXElement(node) {
        const opening = node.openingElement
        if (opening.name.type !== 'JSXIdentifier' || opening.name.name !== 'span') return
        if (node.children.length === 0 || hasNonWhitespaceJsxText(node)) return
        if (getJsxAttr(opening, 'className') || getJsxAttr(opening, 'style')) return
        if (opening.attributes.some((attr) => attr.type === 'JSXSpreadAttribute')) return
        candidates.push(node)
      },
      'Program:exit'() {
        for (const node of candidates) {
          let parent = node.parent
          while (
            parent &&
            (parent.type === 'JSXFragment' ||
              parent.type === 'JSXExpressionContainer' ||
              parent.type === 'ConditionalExpression' ||
              parent.type === 'LogicalExpression' ||
              parent.type === 'ParenthesizedExpression')
          ) {
            parent = parent.parent
          }
          if (!isFlexLikeParent(context, parent)) continue

          const { elements, hasNonElementContent } = inspectWrapperChildren(context, node, jsxVarNames)
          if (elements.length === 0 || hasNonElementContent) continue

          context.report({ node: node.openingElement, messageId: 'bareSpan' })
        }
      }
    }
  }
}

const noInlineBoxInNonflexWrapper = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      nonflexWrapper:
        'Do not wrap an `inline-flex` or `inline-block` element inside a non-flex container here. A block/inline-block wrapper creates a line-box strut from inherited `line-height`, causing vertical misalignment. Add `flex items-center` / `inline-flex items-center` to the wrapper, or remove the wrapper.',
      tooltipWrapper:
        '<Tooltip> renders an `inline-block` wrapper by default; wrapping an `inline-flex` or `inline-block` child without `asChild` or `classNames={{ placeholder: "... inline-flex items-center" }}` introduces a line-box strut and vertical misalignment.'
    }
  },
  create(context) {
    const jsxVarNames = new Set()
    const tooltipCandidates = []
    const wrapperCandidates = []
    const tooltipLocalNames = new Set()
    const uiNamespaceNames = new Set()

    return {
      ImportDeclaration(node) {
        if (typeof node.source?.value !== 'string' || !isUiSource(context, node.source.value)) return
        for (const spec of node.specifiers) {
          if (spec.type === 'ImportSpecifier' && spec.imported.name === 'Tooltip') {
            tooltipLocalNames.add(spec.local.name)
          } else if (spec.type === 'ImportNamespaceSpecifier') {
            uiNamespaceNames.add(spec.local.name)
          }
        }
      },
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier' && exprMayBeJsx(node.init)) {
          jsxVarNames.add(node.id.name)
        }
      },
      JSXElement(node) {
        if (node.children.length === 0 || hasNonWhitespaceJsxText(node)) return
        const opening = node.openingElement
        const isIntrinsic = opening.name.type === 'JSXIdentifier' && /^[a-z]/.test(opening.name.name)

        if (!isIntrinsic) {
          const isCandidateTooltip =
            (opening.name.type === 'JSXIdentifier' && tooltipLocalNames.has(opening.name.name)) ||
            (opening.name.type === 'JSXMemberExpression' &&
              opening.name.object.type === 'JSXIdentifier' &&
              uiNamespaceNames.has(opening.name.object.name) &&
              opening.name.property.name === 'Tooltip')
          if (!isCandidateTooltip) return
          if (uiComponentName(context, opening.name) !== 'Tooltip' || isTruthyJsxBoolProp(opening, 'asChild')) return
          if (isTruthyJsxBoolProp(opening, 'fullWidthTrigger')) return
          const placeholderValue = getTooltipPlaceholderValue(opening)
          const placeholderUtils = getUnscopedUtilities(placeholderValue)
          if (placeholderUtils.includes('flex') || placeholderUtils.includes('inline-flex')) return
          tooltipCandidates.push(node)
          return
        }

        if (opening.name.name !== 'div' && opening.name.name !== 'span') return
        if (opening.attributes.some((attr) => attr.type === 'JSXSpreadAttribute')) return

        const display = getStyleDisplayValue(opening)
        if (display && ['flex', 'inline-flex', 'grid', 'inline-grid', 'contents'].includes(display)) return
        const wrapperUtils = getUnscopedUtilities(getJsxAttr(opening, 'className')?.value)
        if (
          wrapperUtils.some((u) => ['flex', 'inline-flex', 'grid', 'inline-grid', 'contents', 'sr-only'].includes(u))
        ) {
          return
        }
        const isInlineBlockWrapper = wrapperUtils.includes('inline-block') || display === 'inline-block'
        wrapperCandidates.push({ node, isInlineBlockWrapper })
      },
      'Program:exit'() {
        for (const node of tooltipCandidates) {
          const { elements, hasNonElementContent } = inspectWrapperChildren(context, node, jsxVarNames)
          if (hasNonElementContent || !elements.some(isInlineBoxElement)) continue
          context.report({ node: node.openingElement, messageId: 'tooltipWrapper' })
        }

        for (const { node, isInlineBlockWrapper } of wrapperCandidates) {
          const opening = node.openingElement
          let parent = node.parent
          while (
            parent &&
            (parent.type === 'JSXFragment' ||
              parent.type === 'JSXExpressionContainer' ||
              parent.type === 'ConditionalExpression' ||
              parent.type === 'LogicalExpression' ||
              parent.type === 'ParenthesizedExpression')
          ) {
            parent = parent.parent
          }
          if (!isInlineBlockWrapper && !isHorizontalFlexContainer(context, parent)) continue

          // Avoid double-reporting bare <span> already caught by no-bare-span-element-wrapper.
          if (
            opening.name.name === 'span' &&
            !getJsxAttr(opening, 'className') &&
            !getJsxAttr(opening, 'style') &&
            isFlexLikeParent(context, parent)
          ) {
            continue
          }

          const { elements, hasNonElementContent } = inspectWrapperChildren(context, node, jsxVarNames)
          if (hasNonElementContent || !elements.some(isInlineBoxElement)) continue

          context.report({ node: opening, messageId: 'nonflexWrapper' })
        }
      }
    }
  }
}

export default {
  meta: { name: 'cherry-ui' },
  rules: {
    'explicit-nested-button-icon-size': explicitNestedButtonIconSize,
    'no-handwritten-menu-row': noHandwrittenMenuRow,
    'no-popover-menu': noPopoverMenu,
    'no-header-in-setting-group': noHeaderInSettingGroup,
    'dropdown-consistent-inset': dropdownConsistentInset,
    'no-dark-variant-shadowing': noDarkVariantShadowing,
    'no-bare-span-element-wrapper': noBareSpanElementWrapper,
    'no-inline-box-in-nonflex-wrapper': noInlineBoxInNonflexWrapper
  }
}

const uiFiles = [
  'src/renderer/**/*.{ts,tsx}',
  'packages/ui/src/**/*.{ts,tsx}',
  'packages/file-preview/src/**/*.{ts,tsx}'
]

export const overrides = [
  {
    files: ['src/renderer/**/*.tsx'],
    rules: { 'cherry-ui/no-handwritten-menu-row': 'error' }
  },
  {
    files: [...uiFiles, 'plugins/*/src/**/*.tsx'],
    rules: { 'cherry-ui/explicit-nested-button-icon-size': 'error' }
  },
  {
    files: uiFiles,
    rules: {
      'cherry-ui/dropdown-consistent-inset': 'error',
      'cherry-ui/no-bare-span-element-wrapper': 'error',
      'cherry-ui/no-dark-variant-shadowing': 'error',
      'cherry-ui/no-header-in-setting-group': 'error',
      'cherry-ui/no-inline-box-in-nonflex-wrapper': 'error',
      'cherry-ui/no-popover-menu': 'error'
    }
  }
]
