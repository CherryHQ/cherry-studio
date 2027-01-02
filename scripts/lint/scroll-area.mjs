import path from 'node:path'

import { nativeScrollBaseline } from './native-scroll-baseline.mjs'

/**
 * Baseline entries pin a class list, not a token order: a file that keeps the same classes in a
 * different order still matches its entry, so a formatter pass cannot break the baseline.
 */
function normalizeClasses(value) {
  const text = value.trim()
  const unquoted = text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text
  return unquoted.split(/\s+/).filter(Boolean).sort().join(' ')
}

const classHelpers = new Set(['cn', 'clsx', 'cx', 'classNames', 'twMerge', 'twJoin'])

function definition(context, node) {
  let scope = context.sourceCode.getScope(node)
  while (scope) {
    const variable = scope.set.get(node.name)
    if (variable) return variable.defs.length === 1 ? variable.defs[0] : undefined
    scope = scope.upper
  }
}

function resolve(context, node, seen = new Set()) {
  if (node?.type === 'JSXExpressionContainer') return resolve(context, node.expression, seen)
  if (node?.type !== 'Identifier' || seen.has(node.name)) return node
  const def = definition(context, node)
  if (def?.type !== 'Variable' || def.parent?.kind !== 'const') return node
  seen.add(node.name)
  return resolve(context, def.node.init, seen)
}

function scrollComponent(context, name) {
  const identifier = name.type === 'JSXMemberExpression' ? name.object : name
  const def = definition(context, identifier)
  if (def?.type !== 'ImportBinding') return undefined
  const source = def.parent.source.value
  const shared =
    /^@cherrystudio\/ui(?:\/components(?:\/primitives(?:\/scroll-area)?)?)?$/.test(source) ||
    (source.startsWith('.') &&
      path
        .resolve(path.dirname(context.filename), source)
        .replace(/\.(tsx?|jsx?)$/, '')
        .endsWith('/packages/ui/src/components/primitives/scroll-area'))
  const settings = source === '@renderer/components/SettingsPrimitives'
  const virtual =
    /^@renderer\/components\/VirtualList(?:\/(?:DynamicVirtualList|GroupedVirtualList|GroupedSortableVirtualList))?$/.test(
      source
    ) ||
    (source.startsWith('.') &&
      /\/src\/renderer\/components\/VirtualList(?:\/(?:DynamicVirtualList|GroupedVirtualList|GroupedSortableVirtualList))?$/.test(
        path.resolve(path.dirname(context.filename), source).replace(/\.(tsx?|jsx?)$/, '')
      ))
  if (!shared && !settings && !virtual) return undefined
  const exportedName =
    name.type === 'JSXMemberExpression'
      ? def.node.type === 'ImportNamespaceSpecifier' && name.property.name
      : def.node.type === 'ImportSpecifier'
        ? def.node.imported.name
        : def.node.type === 'ImportDefaultSpecifier' && virtual
          ? path.basename(source)
          : undefined
  if (virtual)
    return ['DynamicVirtualList', 'GroupedVirtualList', 'GroupedSortableVirtualList'].includes(exportedName)
      ? { name: exportedName, virtual: true }
      : undefined
  return exportedName === (settings ? 'SettingsContentColumn' : 'ScrollArea')
    ? { name: exportedName, virtual: false }
    : undefined
}

function parseToken(token) {
  let depth = 0
  let start = 0
  const variants = []
  for (let index = 0; index < token.length; index++) {
    if (token[index] === '[' || token[index] === '(') depth++
    if (token[index] === ']' || token[index] === ')') depth--
    if (token[index] === ':' && depth === 0) {
      variants.push(token.slice(start, index))
      start = index + 1
    }
  }
  return { variants, base: token.slice(start) }
}

function utility(token) {
  const { variants, base } = parseToken(token)
  // Arbitrary selector variants can target descendants instead of the scroll container.
  if (variants.some((variant) => variant.startsWith('[') && !variant.startsWith('[@'))) return ''
  return base
}

const scrollbarSlotVariant = /data-slot=(?:["']?)scroll-area-scrollbar(?:["']?)\]\s*\]$/
const viewportSlotVariant = /data-slot=(?:["']?)scroll-area-viewport(?:["']?)\]\s*\]$/

function stripImportant(base) {
  return base.replace(/^!|!$/g, '')
}

function viewportOverflowHideAxis(base) {
  const clean = stripImportant(base)
  if (/^(?:overflow-(?:hidden|clip)|\[overflow:(?:hidden|clip)\])$/.test(clean)) return 'both'
  if (/^(?:overflow-y-(?:hidden|clip)|\[overflow-y:(?:hidden|clip)\])$/.test(clean)) return 'y'
  if (/^(?:overflow-x-(?:hidden|clip)|\[overflow-x:(?:hidden|clip)\])$/.test(clean)) return 'x'
  return null
}

function scrollbarHideUtility(base) {
  return /^(?:hidden|invisible|opacity-0|\[display:none\]|\[visibility:hidden\]|\[opacity:0\])$/.test(
    stripImportant(base)
  )
}

function axisConflicts(hiddenAxis, enabledAxes) {
  if (!hiddenAxis || enabledAxes.size === 0) return false
  if (hiddenAxis === 'both') return true
  return enabledAxes.has(hiddenAxis)
}

function collectOrientationAxes(context, raw, axes, seen = new Set()) {
  const node = resolve(context, raw)
  if (!node || seen.has(node)) return
  seen.add(node)
  if (node.type === 'Literal') {
    if (node.value === 'vertical') axes.add('y')
    else if (node.value === 'horizontal') axes.add('x')
    else if (node.value === 'both') {
      axes.add('x')
      axes.add('y')
    } else if (node.value !== 'none') {
      axes.add('x')
      axes.add('y')
    }
    return
  }
  if (node.type === 'Identifier' && node.name === 'undefined') {
    axes.add('y')
    return
  }
  if (node.type === 'ConditionalExpression') {
    collectOrientationAxes(context, node.consequent, axes, seen)
    collectOrientationAxes(context, node.alternate, axes, seen)
    return
  }
  if (node.type === 'LogicalExpression') {
    collectOrientationAxes(context, node.left, axes, seen)
    collectOrientationAxes(context, node.right, axes, seen)
    return
  }
  axes.add('x')
  axes.add('y')
}

function enabledScrollAxes(context, attributes, component) {
  const axes = new Set()
  if (component.virtual) {
    const horizontalAttr = attributes.find((attribute) => attribute.name === 'horizontal')
    if (!horizontalAttr) {
      axes.add('y')
    } else if (horizontalAttr.value == null) {
      axes.add('x')
    } else {
      const resolved = resolve(context, horizontalAttr.value)
      if (resolved?.type === 'Literal' && resolved.value === true) axes.add('x')
      else if (resolved?.type === 'Literal' && resolved.value === false) axes.add('y')
      else {
        axes.add('x')
        axes.add('y')
      }
    }
    const scrollerStyleAttr = attributes.find((attribute) => attribute.name === 'scrollerStyle')
    if (scrollerStyleAttr) {
      for (const prop of objectProperties(context, scrollerStyleAttr.value)) {
        if (prop.name === 'overflowX') {
          for (const part of classStrings(context, prop.value)) {
            if (/^(auto|scroll)$/.test(part.text.trim())) axes.add('x')
          }
        }
      }
    }
    return axes
  }
  const orientationAttr = attributes.find((attribute) => attribute.name === 'orientation')
  if (!orientationAttr || orientationAttr.value == null) {
    axes.add('y')
    return axes
  }
  collectOrientationAxes(context, orientationAttr.value, axes)
  return axes
}

function paddingClass(token) {
  return /^!?(?:p(?:[xytrblse]|[bi][se]?)?-|\[padding(?:-[\w-]+)?:)/.test(utility(token))
}

function classStrings(context, raw, seen = new Set()) {
  const node = resolve(context, raw)
  if (!node || seen.has(node)) return []
  seen.add(node)
  if (node.type === 'Literal' && typeof node.value === 'string') return [{ node, text: node.value }]
  if (node.type === 'TemplateLiteral')
    return node.quasis.map((part) => ({ node: part, text: part.value.cooked ?? part.value.raw }))
  const children =
    node.type === 'ConditionalExpression'
      ? [node.consequent, node.alternate]
      : node.type === 'LogicalExpression'
        ? [node.left, node.right]
        : node.type === 'ArrayExpression'
          ? node.elements
          : node.type === 'CallExpression' && node.callee.type === 'Identifier' && classHelpers.has(node.callee.name)
            ? node.arguments
            : node.type === 'ObjectExpression'
              ? node.properties.filter((p) => p.type === 'Property' && !p.computed).map((p) => p.key)
              : []
  return children.flatMap((child) => classStrings(context, child, seen))
}

function check(context, value, target, component) {
  for (const { node, text } of classStrings(context, value)) {
    const padding = text.split(/\s+/).filter(paddingClass)
    if (padding.length)
      context.report({ node, messageId: 'contentPadding', data: { component, target, classes: padding.join(' ') } })
  }
}

function objectProperties(context, raw, seen = new Set()) {
  const node = resolve(context, raw)
  if (node?.type !== 'ObjectExpression' || seen.has(node)) return []
  seen.add(node)
  return node.properties.flatMap((property) =>
    property.type === 'SpreadElement'
      ? objectProperties(context, property.argument, seen)
      : property.type === 'Property' && !property.computed
        ? [{ name: property.key.name ?? property.key.value, value: property.value }]
        : []
  )
}

function conditionalObjectProperties(context, raw, seen = new Set()) {
  const node = resolve(context, raw)
  if (!node || seen.has(node)) return []
  seen.add(node)
  if (node.type === 'ConditionalExpression')
    return [
      ...conditionalObjectProperties(context, node.consequent, seen),
      ...conditionalObjectProperties(context, node.alternate, seen)
    ]
  if (node.type === 'LogicalExpression')
    return [
      ...conditionalObjectProperties(context, node.left, seen),
      ...conditionalObjectProperties(context, node.right, seen)
    ]
  if (node.type !== 'ObjectExpression') return []
  return node.properties.flatMap((property) =>
    property.type === 'SpreadElement'
      ? conditionalObjectProperties(context, property.argument, seen)
      : property.type === 'Property' && !property.computed
        ? [{ name: property.key.name ?? property.key.value, value: property.value }]
        : []
  )
}

function checkStyle(context, value, target, component) {
  for (const property of objectProperties(context, value)) {
    if (/^padding(?:[A-Z]|$)/.test(property.name))
      context.report({
        node: property.value,
        messageId: 'contentPadding',
        data: { component, target, classes: property.name }
      })
  }
}

function checkViewport(context, value, component) {
  for (const property of objectProperties(context, value)) {
    if (property.name === 'className') check(context, property.value, 'viewportProps.className', component)
    if (property.name === 'style') checkStyle(context, property.value, 'viewportProps.style', component)
  }
}

function jsxAttributes(context, node) {
  return node.attributes.flatMap((attribute) =>
    attribute.type === 'JSXAttribute'
      ? [{ name: attribute.name.name, value: attribute.value }]
      : objectProperties(context, attribute.argument)
  )
}

const noNativeScroll = {
  meta: {
    type: 'problem',
    schema: [],
    messages: { nativeScroll: 'Use @cherrystudio/ui ScrollArea for vertical scrolling instead of {{value}}.' }
  },
  create(context) {
    // Match individual existing literals, so additional scrollers in the same file still fail.
    const filename = path.relative(context.cwd, context.filename).split(path.sep).join('/')
    const remaining = [...(nativeScrollBaseline[filename] ?? [])].map(normalizeClasses)
    function report(node, value) {
      const existing = remaining.indexOf(normalizeClasses(context.sourceCode.getText(node)))
      if (existing !== -1) {
        remaining.splice(existing, 1)
        return
      }
      context.report({ node, messageId: 'nativeScroll', data: { value } })
    }
    return {
      JSXOpeningElement(node) {
        if (
          node.name.type !== 'JSXIdentifier' ||
          !/^[a-z]/.test(node.name.name) ||
          ['textarea', 'select', 'input'].includes(node.name.name)
        )
          return
        const attrs = jsxAttributes(context, node)
        if (
          attrs.some(
            (attr) =>
              attr.name === 'contentEditable' &&
              (attr.value == null || [true, 'true', 'plaintext-only'].includes(resolve(context, attr.value)?.value))
          )
        )
          return
        for (const attr of attrs) {
          if (attr.name === 'className') {
            for (const part of classStrings(context, attr.value)) {
              const value = part.text
                .split(/\s+/)
                .find((token) =>
                  /^!?(?:overflow(?:-y)?-(?:auto|scroll)|\[overflow(?:-y)?:(?:auto|scroll)\])!?$/.test(utility(token))
                )
              if (value) report(part.node, value)
            }
          }
          if (attr.name === 'style') {
            for (const prop of objectProperties(context, attr.value)) {
              if (prop.name !== 'overflow' && prop.name !== 'overflowY') continue
              for (const part of classStrings(context, prop.value)) {
                if (/^(auto|scroll)$/.test(part.text.trim().split(/\s+/).at(-1))) report(part.node, prop.name)
              }
            }
          }
        }
      }
    }
  }
}

const noContainerPadding = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      contentPadding:
        '{{component}} {{target}} contains padding ({{classes}}). Move content spacing to contentProps.className; keep the scroll boundary unpadded.'
    }
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        const component = scrollComponent(context, node.name)
        if (!component) return
        const attributes = jsxAttributes(context, node)
        if (
          component.virtual &&
          attributes.some(
            (attribute) =>
              attribute.name === 'externalScrollElement' && resolve(context, attribute.value)?.name !== 'undefined'
          )
        )
          return
        for (const attribute of attributes) {
          if (attribute.name === 'className' || (component.virtual && attribute.name === 'scrollAreaClassName'))
            check(context, attribute.value, attribute.name, component.name)
          if (!component.virtual && attribute.name === 'viewportProps')
            checkViewport(context, attribute.value, component.name)
          if (attribute.name === (component.virtual ? 'scrollerStyle' : 'style'))
            checkStyle(context, attribute.value, attribute.name, component.name)
        }
      }
    }
  }
}

const noViewportOverflowHide = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      viewportOverflowHide:
        '{{component}} {{target}} hides overflow on an active scroll axis ({{value}}), which leaves Radix scrollbars visible over non-scrollable content. Use orientation="none" (or narrow orientation) instead.',
      scrollbarSlotHide:
        'Do not hide [data-slot="scroll-area-scrollbar"] via CSS ({{value}}). Use ScrollArea orientation="none" (or narrow orientation) so viewport overflow and scrollbars stay synchronized.',
      viewportSlotOverflowHide:
        'Do not hide overflow on [data-slot="scroll-area-viewport"] via CSS ({{value}}). Use ScrollArea orientation="none" (or narrow orientation) so Radix scrollbars stay synchronized.'
    }
  },
  create(context) {
    function checkOverflowClasses(value, enabledAxes, target, component) {
      for (const { node, text } of classStrings(context, value)) {
        const offending = text
          .split(/\s+/)
          .filter((token) => axisConflicts(viewportOverflowHideAxis(utility(token)), enabledAxes))
        if (offending.length) {
          context.report({
            node,
            messageId: 'viewportOverflowHide',
            data: { component, target, value: offending.join(' ') }
          })
        }
      }
    }

    function checkOverflowStyle(value, enabledAxes, target, component) {
      for (const prop of conditionalObjectProperties(context, value)) {
        if (prop.name !== 'overflow' && prop.name !== 'overflowY' && prop.name !== 'overflowX') continue
        for (const { node, text } of classStrings(context, prop.value)) {
          const parts = text.trim().split(/\s+/).filter(Boolean)
          let conflicts = false
          if (prop.name === 'overflow') {
            if (parts.length === 1) {
              conflicts = (parts[0] === 'hidden' || parts[0] === 'clip') && enabledAxes.size > 0
            } else if (parts.length >= 2) {
              conflicts =
                ((parts[0] === 'hidden' || parts[0] === 'clip') && enabledAxes.has('x')) ||
                ((parts[1] === 'hidden' || parts[1] === 'clip') && enabledAxes.has('y'))
            }
          } else if (prop.name === 'overflowY') {
            conflicts = (parts[0] === 'hidden' || parts[0] === 'clip') && enabledAxes.has('y')
          } else if (prop.name === 'overflowX') {
            conflicts = (parts[0] === 'hidden' || parts[0] === 'clip') && enabledAxes.has('x')
          }
          if (conflicts) {
            context.report({
              node,
              messageId: 'viewportOverflowHide',
              data: { component, target, value: `${prop.name}: ${text.trim()}` }
            })
          }
        }
      }
    }

    function checkSlotOverrides(value) {
      for (const { node, text } of classStrings(context, value)) {
        for (const token of text.split(/\s+/)) {
          if (!token) continue
          const { variants, base } = parseToken(token)
          if (variants.some((variant) => scrollbarSlotVariant.test(variant)) && scrollbarHideUtility(base)) {
            context.report({ node, messageId: 'scrollbarSlotHide', data: { value: token } })
          }
          if (
            variants.some((variant) => viewportSlotVariant.test(variant)) &&
            viewportOverflowHideAxis(base) !== null
          ) {
            context.report({ node, messageId: 'viewportSlotOverflowHide', data: { value: token } })
          }
        }
      }
    }

    return {
      JSXOpeningElement(node) {
        const attributes = jsxAttributes(context, node)
        for (const attribute of attributes) {
          if (attribute.name === 'className') checkSlotOverrides(attribute.value)
        }

        const component = scrollComponent(context, node.name)
        if (!component) return
        if (
          component.virtual &&
          attributes.some(
            (attribute) =>
              attribute.name === 'externalScrollElement' && resolve(context, attribute.value)?.name !== 'undefined'
          )
        )
          return

        const enabledAxes = enabledScrollAxes(context, attributes, component)
        if (enabledAxes.size === 0) return

        for (const attribute of attributes) {
          if (component.virtual) {
            if (attribute.name === 'className')
              checkOverflowClasses(attribute.value, enabledAxes, 'className', component.name)
            if (attribute.name === 'scrollerStyle')
              checkOverflowStyle(attribute.value, enabledAxes, 'scrollerStyle', component.name)
          } else if (attribute.name === 'viewportProps') {
            for (const property of conditionalObjectProperties(context, attribute.value)) {
              if (property.name === 'className')
                checkOverflowClasses(property.value, enabledAxes, 'viewportProps.className', component.name)
              if (property.name === 'style')
                checkOverflowStyle(property.value, enabledAxes, 'viewportProps.style', component.name)
            }
          }
        }
      }
    }
  }
}

export default {
  meta: { name: 'cherry-scroll-area' },
  rules: {
    'no-native-scroll': noNativeScroll,
    'no-container-padding': noContainerPadding,
    'no-viewport-overflow-hide': noViewportOverflowHide
  }
}

export const overrides = [
  {
    files: ['src/renderer/**/*.{ts,tsx}', 'packages/ui/src/**/*.{ts,tsx}', 'packages/file-preview/src/**/*.{ts,tsx}'],
    rules: {
      'cherry-scroll-area/no-container-padding': 'error',
      'cherry-scroll-area/no-native-scroll': 'error',
      'cherry-scroll-area/no-viewport-overflow-hide': 'error'
    }
  }
]
