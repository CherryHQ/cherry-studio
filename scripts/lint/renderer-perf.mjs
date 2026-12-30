import path from 'node:path'

import { rendererPerfBaseline } from './renderer-perf-baseline.mjs'

const CLASS_HELPERS = new Set(['cn', 'clsx', 'cx', 'cva', 'classNames', 'twMerge', 'twJoin'])
const ARRAY_CLASS_CHAIN_METHODS = new Set(['join', 'filter', 'concat', 'flat'])

const SYNC_LAYOUT_METHODS = new Set(['getBoundingClientRect', 'getClientRects'])
const SYNC_LAYOUT_GLOBALS = new Set(['getComputedStyle'])
const SYNC_LAYOUT_PROPS = new Set([
  'offsetWidth',
  'offsetHeight',
  'offsetTop',
  'offsetLeft',
  'clientWidth',
  'clientHeight',
  'scrollWidth',
  'scrollHeight'
])

const CHAINED_CALLBACK_MIN_TOTAL = 8
const CHAINED_CALLBACK_MIN_REFS = 4

function relativePosixPath(context) {
  return path.relative(context.cwd, context.filename).split(path.sep).join('/')
}

function consumeBaseline(remaining, entry) {
  const index = remaining.indexOf(entry)
  if (index < 0) return false
  remaining.splice(index, 1)
  return true
}

function hookName(callee) {
  if (callee?.type === 'Identifier') return callee.name
  if (
    callee?.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object?.type === 'Identifier' &&
    (callee.object.name === 'React' || callee.object.name === 'react')
  ) {
    return callee.property?.type === 'Identifier' ? callee.property.name : undefined
  }
  return undefined
}

function isFunctionNode(node) {
  return (
    node?.type === 'FunctionDeclaration' ||
    node?.type === 'FunctionExpression' ||
    node?.type === 'ArrowFunctionExpression'
  )
}

function enclosingFunction(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (isFunctionNode(current)) return current
  }
  return undefined
}

function functionLabel(fn) {
  if (fn.id?.name) return fn.id.name
  if (fn.parent?.type === 'VariableDeclarator' && fn.parent.id?.type === 'Identifier') {
    return fn.parent.id.name
  }
  if (fn.parent?.type === 'CallExpression' && fn.parent.parent?.type === 'VariableDeclarator') {
    const { id } = fn.parent.parent
    if (id?.type === 'Identifier') return id.name
  }
  return '<anonymous>'
}

function walk(node, visitor, skipNestedFunctions = false) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visitor, skipNestedFunctions)
    return
  }
  if (!node.type) return
  if (skipNestedFunctions && isFunctionNode(node)) return
  if (visitor(node) === false) return
  for (const key of Object.keys(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue
    walk(node[key], visitor, skipNestedFunctions)
  }
}

function parseTailwindUtility(token) {
  let depth = 0
  let start = 0
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]
    if (ch === '[' || ch === '(') depth += 1
    else if (ch === ']' || ch === ')') depth = Math.max(0, depth - 1)
    else if (ch === ':' && depth === 0) start = i + 1
  }
  return token.slice(start).replace(/^!|!$/g, '')
}

function classifyDisallowedClassToken(token) {
  const base = parseTailwindUtility(token)
  if (!base) return undefined
  if (base === 'transition-all') return 'broadTransition'
  if (base === 'will-change-transform' || base === 'will-change-scroll' || base === 'will-change-contents') {
    return 'layerPromotion'
  }
  if (/^will-change-\[(?!auto\]|var\()/.test(base)) {
    return 'layerPromotion'
  }
  if (
    base === 'transform-[translateZ(0)]' ||
    base === '[transform:translateZ(0)]' ||
    base === 'translate-z-0' ||
    base === 'transform-gpu'
  ) {
    return 'layerPromotion'
  }
  return undefined
}

function collectClassTokenNodes(node, out, conditional = false) {
  if (!node) return
  if (node.type === 'Literal' && typeof node.value === 'string') {
    out.push({ node, text: node.value, conditional })
    return
  }
  if (node.type === 'TemplateLiteral') {
    for (const quasi of node.quasis) {
      out.push({ node: quasi, text: quasi.value.cooked ?? quasi.value.raw, conditional })
    }
    for (const expr of node.expressions) collectClassTokenNodes(expr, out, conditional)
    return
  }
  if (node.type === 'CallExpression') {
    const calleeName =
      node.callee?.type === 'Identifier'
        ? node.callee.name
        : node.callee?.type === 'MemberExpression' &&
            !node.callee.computed &&
            node.callee.property?.type === 'Identifier'
          ? node.callee.property.name
          : undefined
    if (calleeName && CLASS_HELPERS.has(calleeName)) {
      for (const arg of node.arguments) collectClassTokenNodes(arg, out, conditional)
      return
    }
    // Support static array-join class assembly such as `[...].filter(Boolean).join(' ')`.
    if (node.callee?.type === 'MemberExpression' && calleeName && ARRAY_CLASS_CHAIN_METHODS.has(calleeName)) {
      collectClassTokenNodes(node.callee.object, out, conditional)
      if (calleeName === 'concat') {
        for (const arg of node.arguments) collectClassTokenNodes(arg, out, conditional)
      }
    }
    return
  }
  if (node.type === 'ConditionalExpression') {
    collectClassTokenNodes(node.consequent, out, true)
    collectClassTokenNodes(node.alternate, out, true)
    return
  }
  if (node.type === 'LogicalExpression') {
    collectClassTokenNodes(node.left, out, true)
    collectClassTokenNodes(node.right, out, true)
    return
  }
  if (node.type === 'ArrayExpression') {
    for (const element of node.elements) collectClassTokenNodes(element, out, conditional)
    return
  }
  if (node.type === 'ObjectExpression') {
    for (const prop of node.properties) {
      if (prop.type !== 'Property') continue
      const alwaysEnabled = prop.value?.type === 'Literal' && prop.value.value === true
      if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') {
        out.push({ node: prop.key, text: prop.key.value, conditional: alwaysEnabled ? conditional : true })
      }
      collectClassTokenNodes(prop.value, out, true)
    }
  }
}

function isRefCurrentAssignmentStatement(stmt) {
  if (stmt.type !== 'ExpressionStatement') return false
  const expr = stmt.expression
  if (expr.type !== 'AssignmentExpression' || expr.operator !== '=') return false
  return (
    expr.left.type === 'MemberExpression' &&
    !expr.left.computed &&
    expr.left.property?.type === 'Identifier' &&
    expr.left.property.name === 'current'
  )
}

function isPureRefSyncBody(body) {
  if (!body) return false
  if (body.type !== 'BlockStatement') {
    return (
      body.type === 'AssignmentExpression' &&
      body.operator === '=' &&
      body.left.type === 'MemberExpression' &&
      !body.left.computed &&
      body.left.property?.type === 'Identifier' &&
      body.left.property.name === 'current'
    )
  }
  if (body.body.length === 0) return false
  for (const stmt of body.body) {
    if (isRefCurrentAssignmentStatement(stmt)) continue
    if (stmt.type === 'ReturnStatement' && isFunctionNode(stmt.argument) && isPureRefSyncBody(stmt.argument.body)) {
      continue
    }
    return false
  }
  return true
}

function isAssignmentTarget(node) {
  const parent = node.parent
  if (!parent) return false
  if (parent.type === 'AssignmentExpression' && parent.left === node) return true
  if (parent.type === 'UpdateExpression' && parent.argument === node) return true
  return false
}

function unwrapHelperFunction(expr) {
  if (isFunctionNode(expr)) return expr
  if (expr?.type === 'CallExpression' && hookName(expr.callee) === 'useCallback' && isFunctionNode(expr.arguments[0])) {
    return expr.arguments[0]
  }
  return undefined
}

function collectScopeHelpers(statements, helpers) {
  if (!Array.isArray(statements)) return
  for (const stmt of statements) {
    const target = stmt?.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (!target) continue
    if (target.type === 'FunctionDeclaration' && target.id?.name) {
      helpers.set(target.id.name, target)
    } else if (target.type === 'VariableDeclaration') {
      for (const decl of target.declarations) {
        if (decl.id?.type !== 'Identifier') continue
        const helper = unwrapHelperFunction(decl.init)
        if (helper) helpers.set(decl.id.name, helper)
      }
    }
  }
}

function collectResolvableHelpers(callback) {
  const scopes = []
  for (let current = callback; current; current = current.parent) {
    if (current.type === 'Program' && Array.isArray(current.body)) {
      scopes.push(current.body)
    } else if (current.type === 'BlockStatement' && Array.isArray(current.body)) {
      scopes.push(current.body)
    } else if (isFunctionNode(current) && current.body?.type === 'BlockStatement') {
      if (scopes[scopes.length - 1] !== current.body.body) {
        scopes.push(current.body.body)
      }
    }
  }
  const helpers = new Map()
  // Walk from outermost (module) to innermost (layout effect) so local bindings shadow outer ones.
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    collectScopeHelpers(scopes[i], helpers)
  }
  return helpers
}

function findSyncLayoutReads(callback) {
  const helpers = collectResolvableHelpers(callback)
  const topLevelCalls = new Set()

  const reads = []
  const visitedBodies = new Set()

  function scanBody(bodyNode) {
    if (!bodyNode || visitedBodies.has(bodyNode)) return
    visitedBodies.add(bodyNode)

    walk(
      bodyNode,
      (node) => {
        if (node.type === 'CallExpression') {
          if (node.callee?.type === 'Identifier') {
            if (SYNC_LAYOUT_GLOBALS.has(node.callee.name)) {
              reads.push({ node, api: node.callee.name })
            } else if (helpers.has(node.callee.name)) {
              topLevelCalls.add(node.callee.name)
            }
          } else if (
            node.callee?.type === 'MemberExpression' &&
            !node.callee.computed &&
            node.callee.property?.type === 'Identifier'
          ) {
            const propName = node.callee.property.name
            if (SYNC_LAYOUT_METHODS.has(propName)) {
              reads.push({ node, api: propName })
            } else if (SYNC_LAYOUT_GLOBALS.has(propName)) {
              reads.push({ node, api: propName })
            }
          }
        } else if (
          node.type === 'MemberExpression' &&
          !node.computed &&
          node.property?.type === 'Identifier' &&
          SYNC_LAYOUT_PROPS.has(node.property.name) &&
          !isAssignmentTarget(node)
        ) {
          // Ignore calls like foo.scrollHeight() (non-DOM custom helpers) and TS type nodes.
          if (node.parent?.type === 'CallExpression' && node.parent.callee === node) return
          reads.push({ node, api: node.property.name })
        }
      },
      true
    )
  }

  scanBody(callback.body)

  // Follow same-file helper functions invoked synchronously (never deferred into rAF/observers).
  const queue = [...topLevelCalls]
  while (queue.length > 0) {
    const helperName = queue.shift()
    const helper = helpers.get(helperName)
    if (!helper) continue
    const prevSize = topLevelCalls.size
    scanBody(helper.body)
    if (topLevelCalls.size > prevSize) {
      for (const nextName of topLevelCalls) {
        const nextHelper = helpers.get(nextName)
        if (nextHelper && !visitedBodies.has(nextHelper.body)) queue.push(nextName)
      }
    }
  }

  return reads
}

function collectReferencedIdentifiers(node) {
  const names = new Set()
  walk(node, (current) => {
    if (current.type !== 'Identifier') return
    const parent = current.parent
    if (parent?.type === 'MemberExpression' && !parent.computed && parent.property === current) return
    if (parent?.type === 'Property' && !parent.computed && !parent.shorthand && parent.key === current) return
    names.add(current.name)
  })
  return names
}

export const overrides = [
  {
    files: ['src/renderer/**/*.{ts,tsx}', 'packages/ui/src/**/*.{ts,tsx}', 'packages/file-preview/src/**/*.{ts,tsx}'],
    excludeFiles: ['**/__tests__/**', '**/*.test.*', '**/*.spec.*', '**/*.stories.*'],
    rules: {
      'renderer-perf/no-broad-transition-or-layer-promotion': 'error',
      'renderer-perf/no-sync-layout-read-in-layout-effect': 'error',
      'renderer-perf/no-chained-callback-cluster': 'error'
    }
  }
]

export default {
  meta: { name: 'renderer-perf' },
  rules: {
    'no-broad-transition-or-layer-promotion': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description:
            'Disallow `transition-all` and unconditional GPU layer-promotion utilities (`will-change-transform`, `transform-[translateZ(0)]`, `transform-gpu`) in renderer and UI components.'
        },
        messages: {
          broadTransition:
            "Avoid '{{token}}': it animates layout properties on state changes and amplifies style-recalc/INP cost. Narrow to specific properties such as 'transition-colors', 'transition-opacity', or 'transition-[color,background-color,opacity]'.",
          layerPromotion:
            "Avoid unconditional '{{token}}': permanent compositor layer promotion consumes GPU memory and CPU across background tabs and virtualized rows. Gate will-change with a visibility CSS variable (`will-change-[var(--visible-animation-will-change,auto)]`) or apply it conditionally only during active motion (e.g. `isDragging && 'will-change-transform'`)."
        }
      },
      create(context) {
        const filename = relativePosixPath(context)
        const remaining = [...(rendererPerfBaseline.broadTransitionOrLayerPromotion[filename] ?? [])]
        const visited = new Set()

        function inspectExpression(expression) {
          const fragments = []
          collectClassTokenNodes(expression, fragments)
          for (const fragment of fragments) {
            if (visited.has(fragment.node)) continue
            visited.add(fragment.node)
            const tokens = fragment.text.split(/\s+/).filter(Boolean)
            for (const token of tokens) {
              const messageId = classifyDisallowedClassToken(token)
              if (!messageId) continue
              // Active-motion conditional layer promotion (e.g. `isDragging && 'will-change-transform'`) is allowed.
              if (messageId === 'layerPromotion' && fragment.conditional) continue
              if (consumeBaseline(remaining, token)) continue
              context.report({
                node: fragment.node,
                messageId,
                data: { token }
              })
            }
          }
        }

        return {
          JSXAttribute(node) {
            if (node.name?.type !== 'JSXIdentifier') return
            if (node.name.name !== 'className' && !node.name.name.endsWith('ClassName')) return
            if (!node.value) return
            const expr = node.value.type === 'JSXExpressionContainer' ? node.value.expression : node.value
            inspectExpression(expr)
          },
          CallExpression(node) {
            if (node.callee?.type !== 'Identifier' || !CLASS_HELPERS.has(node.callee.name)) return
            for (const arg of node.arguments) inspectExpression(arg)
          }
        }
      }
    },

    'no-sync-layout-read-in-layout-effect': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description:
            'Disallow dependency-less `useLayoutEffect` and synchronous DOM layout/style measurements inside `useLayoutEffect`.'
        },
        messages: {
          missingDeps:
            'Avoid calling `useLayoutEffect` without a dependency array: it runs synchronously before paint on every render. Pass explicit dependencies or defer work to `useEffect`.',
          syncLayoutRead:
            "Avoid synchronous DOM layout/style read '{{api}}' inside `useLayoutEffect`: reading geometry after React mutates the DOM forces synchronous style/layout reflow. Defer measurements into `requestAnimationFrame` or `ResizeObserver`."
        }
      },
      create(context) {
        const filename = relativePosixPath(context)
        const remaining = [...(rendererPerfBaseline.syncLayoutReadInLayoutEffect[filename] ?? [])]

        return {
          CallExpression(node) {
            if (hookName(node.callee) !== 'useLayoutEffect') return
            const callback = node.arguments[0]
            if (!callback || !isFunctionNode(callback)) return

            if (node.arguments.length < 2 && !isPureRefSyncBody(callback.body)) {
              if (!consumeBaseline(remaining, 'missing-deps')) {
                context.report({ node, messageId: 'missingDeps' })
              }
            }

            const reads = findSyncLayoutReads(callback)
            for (const read of reads) {
              if (consumeBaseline(remaining, read.api)) continue
              context.report({
                node: read.node,
                messageId: 'syncLayoutRead',
                data: { api: read.api }
              })
            }
          }
        }
      }
    },

    'no-chained-callback-cluster': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description:
            'Disallow large clusters of mutually-referencing `useCallback` hooks in a single component or hook, which can retain stale render closures via V8 shared Context chains.'
        },
        messages: {
          cluster:
            "Component/hook '{{name}}' defines {{total}} `useCallback` hooks with {{chained}} distinct intra-component callback references, which can create V8 shared-context closure chains retaining stale renders. Extract action factories to module scope with a single `depsRef` or isolate state in a child component/store.",
          clusterGrowth:
            "Baselined component/hook '{{name}}' grew to {{total}} `useCallback` hooks and {{chained}} distinct callback references (ceiling: {{maxTotal}} callbacks / {{maxChained}} references). Do not add callbacks to a baselined cluster; extract action factories to module scope with a single `depsRef`."
        }
      },
      create(context) {
        const filename = relativePosixPath(context)
        const fileBaseline = rendererPerfBaseline.chainedCallbackCluster[filename]
        const remainingCounts = new Map(Object.entries(fileBaseline ?? {}).map(([label, ceiling]) => [label, ceiling]))
        const functions = new Map()

        return {
          CallExpression(node) {
            if (hookName(node.callee) !== 'useCallback') return
            const declarator = node.parent
            if (declarator?.type !== 'VariableDeclarator' || declarator.id?.type !== 'Identifier') return
            const fn = enclosingFunction(node)
            if (!fn) return
            let list = functions.get(fn)
            if (!list) {
              list = []
              functions.set(fn, list)
            }
            list.push({
              name: declarator.id.name,
              node,
              callback: node.arguments[0],
              deps: node.arguments[1]
            })
          },
          'Program:exit'() {
            for (const [fn, callbacks] of functions.entries()) {
              if (callbacks.length < CHAINED_CALLBACK_MIN_TOTAL) continue
              const callbackNames = new Set(callbacks.map((item) => item.name))
              let chainedRefs = 0
              for (const item of callbacks) {
                const refs = collectReferencedIdentifiers(item.callback)
                if (item.deps) {
                  for (const depRef of collectReferencedIdentifiers(item.deps)) refs.add(depRef)
                }
                refs.delete(item.name)
                for (const ref of refs) {
                  if (callbackNames.has(ref)) chainedRefs += 1
                }
              }
              if (chainedRefs < CHAINED_CALLBACK_MIN_REFS) continue
              const label = functionLabel(fn)
              const ceiling = remainingCounts.get(label)
              if (ceiling) {
                remainingCounts.delete(label)
                if (callbacks.length <= ceiling.callbacks && chainedRefs <= ceiling.refs) {
                  continue
                }
                context.report({
                  node: callbacks[0].node,
                  messageId: 'clusterGrowth',
                  data: {
                    name: label,
                    total: String(callbacks.length),
                    chained: String(chainedRefs),
                    maxTotal: String(ceiling.callbacks),
                    maxChained: String(ceiling.refs)
                  }
                })
                continue
              }
              context.report({
                node: callbacks[0].node,
                messageId: 'cluster',
                data: {
                  name: label,
                  total: String(callbacks.length),
                  chained: String(chainedRefs)
                }
              })
            }
          }
        }
      }
    }
  }
}
