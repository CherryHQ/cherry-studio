const CHEVRON_NAMES = new Set(['ChevronDown', 'ChevronRight'])
const CONTENT_WIDTH_TOKENS = new Set(['w-fit', 'w-max', 'flex-initial', 'flex-none', 'max-w-max'])
const OVERLAY_TOKENS = /^(?:after:absolute|after:inset-0|absolute)$/

function definition(context, node) {
  let scope = context.sourceCode.getScope(node)
  while (scope) {
    const variable = scope.set.get(node.name)
    if (variable) return variable.defs.length === 1 ? variable.defs[0] : undefined
    scope = scope.upper
  }
}

function isLucideChevron(context, node) {
  if (node.type !== 'JSXIdentifier' || !CHEVRON_NAMES.has(node.name)) return false
  const def = definition(context, node)
  if (def?.type !== 'ImportBinding') return false
  const source = def.parent.source.value
  const imported = def.node.imported?.name
  return source === 'lucide-react' && imported === node.name
}

function collectClassStrings(node, out) {
  if (!node) return
  if (node.type === 'Literal' && typeof node.value === 'string') {
    out.push(node.value)
    return
  }
  if (node.type === 'TemplateLiteral') {
    for (const quasi of node.quasis) out.push(quasi.value.cooked ?? quasi.value.raw)
    for (const expr of node.expressions) collectClassStrings(expr, out)
    return
  }
  if (node.type === 'CallExpression') {
    for (const arg of node.arguments) collectClassStrings(arg, out)
    return
  }
  if (node.type === 'ConditionalExpression') {
    collectClassStrings(node.consequent, out)
    collectClassStrings(node.alternate, out)
    return
  }
  if (node.type === 'LogicalExpression') {
    collectClassStrings(node.left, out)
    collectClassStrings(node.right, out)
    return
  }
  if (node.type === 'ArrayExpression') {
    for (const element of node.elements) collectClassStrings(element, out)
    return
  }
  if (node.type === 'ObjectExpression') {
    for (const property of node.properties) collectClassStrings(property.value, out)
  }
}

function classTokens(openingElement) {
  const attr = openingElement.attributes.find((attr) => attr.type === 'JSXAttribute' && attr.name?.name === 'className')
  if (!attr?.value) return []
  const expression = attr.value.type === 'JSXExpressionContainer' ? attr.value.expression : attr.value
  const strings = []
  collectClassStrings(expression, strings)
  return strings.flatMap((value) => value.split(/\s+/)).filter(Boolean)
}

function hasChevronChild(context, element) {
  return element.children.some(
    (child) =>
      child.type === 'JSXElement' &&
      child.openingElement.name.type === 'JSXIdentifier' &&
      isLucideChevron(context, child.openingElement.name)
  )
}

function slotWrapperContent(element) {
  const children = element.children.filter((child) => !(child.type === 'JSXText' && child.value.trim() === ''))
  if (children.length !== 1) return undefined
  const [child] = children
  if (child.type !== 'JSXExpressionContainer') return undefined
  const { expression } = child
  if (
    expression.type !== 'Identifier' &&
    expression.type !== 'MemberExpression' &&
    expression.type !== 'CallExpression'
  ) {
    return undefined
  }
  return expression
}

function isConditionalJsxElement(expression) {
  if (expression.type === 'ConditionalExpression') {
    const { consequent, alternate } = expression
    if (consequent.type === 'JSXElement' && alternate.type === 'Literal' && alternate.value === null) {
      return consequent
    }
    if (alternate.type === 'JSXElement' && consequent.type === 'Literal' && consequent.value === null) {
      return alternate
    }
    return undefined
  }
  if (
    expression.type === 'LogicalExpression' &&
    expression.operator === '&&' &&
    expression.right.type === 'JSXElement'
  ) {
    return expression.right
  }
}

const noContentWidthChevron = {
  meta: {
    type: 'problem',
    schema: [],
    docs: {
      description:
        'Disallow content-width disclosure chevron rows so expand/collapse chevrons stay on the row trailing edge.'
    },
    messages: {
      contentWidth:
        'A row with a collapse chevron must not size to its content ({{tokens}}). Stretch the trigger with `w-full` or `flex-1`, or use an absolute overlay trigger (`after:absolute after:inset-0`).'
    }
  },
  create(context) {
    return {
      JSXElement(node) {
        if (!hasChevronChild(context, node)) return
        const tokens = classTokens(node.openingElement)
        if (tokens.some((token) => OVERLAY_TOKENS.test(token))) return
        const contentWidth = tokens.filter((token) => CONTENT_WIDTH_TOKENS.has(token))
        if (contentWidth.length === 0) return
        context.report({
          node: node.openingElement,
          messageId: 'contentWidth',
          data: { tokens: contentWidth.join(', ') }
        })
      }
    }
  }
}

const noEmptySlotGap = {
  meta: {
    type: 'problem',
    schema: [],
    docs: {
      description:
        'Require `empty:hidden` on conditional slot wrappers inside gap layouts because a React element is truthy even when it renders null.'
    },
    messages: {
      emptySlot:
        'A conditional wrapper around `{{slot}}` can stay mounted while rendering nothing; in this gap layout it still consumes gap space. Add `empty:hidden` to the wrapper or render the slot without a wrapper.'
    }
  },
  create(context) {
    return {
      JSXExpressionContainer(node) {
        const wrapper = isConditionalJsxElement(node.expression)
        if (!wrapper) return
        const wrapperTokens = classTokens(wrapper.openingElement)
        if (wrapperTokens.includes('empty:hidden')) return
        if (!wrapperTokens.includes('shrink-0')) return
        if (wrapper.openingElement.name.type !== 'JSXIdentifier' || wrapper.openingElement.name.name !== 'div') return
        const slot = slotWrapperContent(wrapper)
        if (!slot) return
        const parent = node.parent
        if (parent.type !== 'JSXElement') return
        const parentTokens = classTokens(parent.openingElement)
        if (!parentTokens.some((token) => token.startsWith('gap-'))) return
        const slotName =
          slot.type === 'Identifier'
            ? slot.name
            : slot.type === 'MemberExpression'
              ? (slot.property?.name ?? 'slot')
              : 'slot'
        context.report({
          node: wrapper.openingElement,
          messageId: 'emptySlot',
          data: { slot: slotName }
        })
      }
    }
  }
}

export default {
  meta: { name: 'chat-row-layout' },
  rules: {
    'no-content-width-chevron': noContentWidthChevron,
    'no-empty-slot-gap': noEmptySlotGap
  }
}

const TEST_EXCLUDES = ['**/__tests__/**', '**/__mocks__/**', '**/*.test.*']

export const overrides = [
  {
    files: ['src/renderer/components/chat/messages/**/*.{ts,tsx}'],
    excludeFiles: TEST_EXCLUDES,
    rules: {
      'chat-row-layout/no-content-width-chevron': 'error'
    }
  },
  {
    files: ['src/renderer/components/chat/**/*.{ts,tsx}', 'src/renderer/components/composer/**/*.{ts,tsx}'],
    excludeFiles: TEST_EXCLUDES,
    rules: {
      'chat-row-layout/no-empty-slot-gap': 'error'
    }
  }
]
