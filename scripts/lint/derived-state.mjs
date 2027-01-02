import path from 'node:path'

import { derivedStateBaseline } from './derived-state-baseline.mjs'

const EFFECT_HOOKS = new Set(['useEffect', 'useLayoutEffect'])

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

function propBindings(fn) {
  const names = new Set()
  const param = fn?.params?.[0]
  if (!param) return names
  if (param.type === 'Identifier') names.add(param.name)
  if (param.type === 'AssignmentPattern' && param.left.type === 'Identifier') names.add(param.left.name)
  if (param.type === 'ObjectPattern') {
    for (const property of param.properties) {
      if (property.type !== 'Property') continue
      let value = property.value
      if (value.type === 'AssignmentPattern') value = value.left
      if (value.type === 'Identifier') names.add(value.name)
    }
  }
  return names
}

function walk(node, visitor, skipNestedFunctions = false) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visitor, skipNestedFunctions)
    return
  }
  if (!node.type) return
  if (skipNestedFunctions && /Function(Declaration|Expression)|ArrowFunctionExpression/.test(node.type)) return
  if (visitor(node) === false) return
  for (const key of Object.keys(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue
    walk(node[key], visitor, skipNestedFunctions)
  }
}

function referencedNames(node) {
  const names = new Set()
  walk(node, (current) => {
    if (current.type === 'Identifier') names.add(current.name)
  })
  return names
}

function enclosingFunction(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (/Function(Declaration|Expression)|ArrowFunctionExpression/.test(current.type)) return current
  }
  return undefined
}

function findSetterCalls(callback, setters) {
  const calls = []
  walk(
    callback.body,
    (node) => {
      if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && setters.has(node.callee.name)) {
        calls.push(node)
      }
    },
    true
  )
  return calls
}

export const overrides = [
  {
    files: ['src/renderer/**/*.{ts,tsx}', 'packages/ui/src/**/*.{ts,tsx}', 'packages/file-preview/src/**/*.{ts,tsx}'],
    excludeFiles: ['**/__tests__/**', '**/*.test.*', '**/*.spec.*'],
    rules: {
      'derived-state/no-prop-sync-in-effect': 'error'
    }
  }
]

export default {
  meta: { name: 'derived-state' },
  rules: {
    'no-prop-sync-in-effect': {
      meta: {
        type: 'problem',
        docs: {
          description:
            'Disallow syncing a prop into state inside an effect when the state was initialized from that prop. Derive the value during render or reset it with a key instead.'
        },
        messages: {
          sync: "Do not sync prop '{{prop}}' into state with '{{setter}}' inside {{hook}}. Derive the value during render or reset the state with a `key`."
        }
      },
      create(context) {
        const functions = new Map()

        function entryFor(fn) {
          let entry = functions.get(fn)
          if (!entry) {
            entry = { props: propBindings(fn), states: [], effects: [] }
            functions.set(fn, entry)
          }
          return entry
        }

        return {
          CallExpression(node) {
            const name = hookName(node.callee)
            if (name === 'useState') {
              const declarator = node.parent
              if (declarator?.type !== 'VariableDeclarator' || declarator.id?.type !== 'ArrayPattern') return
              const [stateNode, setterNode] = declarator.id.elements
              if (stateNode?.type !== 'Identifier' || setterNode?.type !== 'Identifier') return
              const initializer = node.arguments[0]
              if (!initializer) return
              const fn = enclosingFunction(node)
              if (!fn) return
              const entry = entryFor(fn)
              const initNames = referencedNames(initializer)
              const usedProps = new Set([...initNames].filter((key) => entry.props.has(key)))
              if (usedProps.size) entry.states.push({ setter: setterNode.name, props: usedProps })
              return
            }
            if (EFFECT_HOOKS.has(name)) {
              const callback = node.arguments[0]
              if (!callback || !/Function(Expression)|ArrowFunctionExpression/.test(callback.type)) return
              const fn = enclosingFunction(node)
              if (!fn) return
              const entry = entryFor(fn)
              const deps = node.arguments[1]
              const depNames = deps?.type === 'ArrayExpression' ? referencedNames(deps) : undefined
              entry.effects.push({ hook: name, callback, depNames })
            }
          },
          'Program:exit'() {
            const filename = path.relative(context.cwd, context.filename).split(path.sep).join('/')
            const remaining = [...(derivedStateBaseline[filename] ?? [])]
            for (const entry of functions.values()) {
              if (!entry.states.length || !entry.effects.length) continue
              for (const effect of entry.effects) {
                const setters = new Set(entry.states.map((state) => state.setter))
                const calls = findSetterCalls(effect.callback, setters)
                if (!calls.length) continue
                for (const call of calls) {
                  const state = entry.states.find((item) => item.setter === call.callee.name)
                  if (!state) continue
                  const syncedProps = [...state.props].filter(
                    (prop) => effect.depNames === undefined || effect.depNames.has(prop)
                  )
                  if (!syncedProps.length) continue
                  const baselineIndex = remaining.indexOf(state.setter)
                  if (baselineIndex >= 0) {
                    remaining.splice(baselineIndex, 1)
                    continue
                  }
                  context.report({
                    node: call,
                    messageId: 'sync',
                    data: { prop: syncedProps.join(', '), setter: state.setter, hook: effect.hook }
                  })
                }
              }
            }
          }
        }
      }
    }
  }
}
