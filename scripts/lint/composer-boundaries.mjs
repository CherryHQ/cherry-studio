const COMPOSER_SLOT_COMPONENTS = new Set(['ChatComposerSlot', 'AgentComposerSlot'])

const COMPOSER_SHELL_COMPONENTS = new Set([
  ...COMPOSER_SLOT_COMPONENTS,
  'ChatPlacementComposer',
  'AgentComposer',
  'AgentHomeComposer',
  'ComposerSurface'
])

const VOLATILE_COMPOSER_PROPS = new Set([
  'messages',
  'uiMessages',
  'liveAssistants',
  'activeLiveReply',
  'partsByMessageId',
  'streamingLayers',
  'contextUsage',
  'localView',
  'providerQuotaExhausted',
  'suggestSubscriptionModel',
  'lastUsedModelId',
  'lastUsedModelPending',
  'chatTarget',
  'queuedSessionDeliveries',
  'promptSuggestionMessages'
])

const SLOT_BUSINESS_ENTITY_PROPS = new Set([
  'topic',
  'session',
  'activeAgent',
  'activeModel',
  'assistantContext',
  'providers',
  'workspaceWarning'
])

const SURFACE_RENDER_PROPS = new Set([
  'sendAccessory',
  'renderLeftControls',
  'renderAboveControls',
  'renderBelowControls',
  'renderCompactControls',
  'renderPrimaryAction'
])

const MEMOIZED_SLOT_COMPONENTS = new Set(['ChatComposerSlot', 'AgentComposerSlot', 'ChatMain', 'AgentChatMain'])

const UNSELECTED_VOLATILE_HOOKS = new Set(['useLocalAgentSessionInfo', 'useCherryCloudReceipt'])

const SHELL_OWNERS = new Set([
  'ChatContent',
  'ChatContentInner',
  'AgentChat',
  'AgentChatSessionCenter',
  'AgentComposerRoot',
  'AgentComposerInner',
  'ChatComposerRoot',
  'ChatComposerInner',
  'ComposerSurface',
  'DeferredComposerSurface',
  'ComposerSurfaceRuntime'
])

function jsxComponentName(nameNode) {
  if (!nameNode) return undefined
  if (nameNode.type === 'JSXIdentifier') return nameNode.name
  return undefined
}

function containsInlineFunction(expr) {
  if (!expr) return false
  if (expr.type === 'ArrowFunctionExpression' || expr.type === 'FunctionExpression') return true
  if (expr.type === 'ConditionalExpression') {
    return containsInlineFunction(expr.consequent) || containsInlineFunction(expr.alternate)
  }
  if (expr.type === 'LogicalExpression') {
    return containsInlineFunction(expr.left) || containsInlineFunction(expr.right)
  }
  return false
}

function inlineValueKind(expr) {
  if (!expr) return undefined
  if (expr.type === 'ArrowFunctionExpression' || expr.type === 'FunctionExpression') return 'function'
  if (expr.type === 'ObjectExpression') return 'object literal'
  if (expr.type === 'ArrayExpression') return 'array literal'
  if (expr.type === 'ConditionalExpression') {
    return inlineValueKind(expr.consequent) ?? inlineValueKind(expr.alternate)
  }
  if (expr.type === 'LogicalExpression') {
    return inlineValueKind(expr.left) ?? inlineValueKind(expr.right)
  }
  return undefined
}

function enclosingTopLevelComponentName(node) {
  let matched
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'FunctionDeclaration' && current.id?.name) {
      matched = current.id.name
    } else if (
      (current.type === 'ArrowFunctionExpression' || current.type === 'FunctionExpression') &&
      current.parent?.type === 'VariableDeclarator' &&
      current.parent.id?.type === 'Identifier'
    ) {
      matched = current.parent.id.name
    }
    if (matched && SHELL_OWNERS.has(matched)) return matched
  }
  return undefined
}

const noVolatileComposerProps = {
  meta: {
    type: 'problem',
    schema: [],
    docs: {
      description:
        'Prevent prop-drilling volatile streaming, usage, or local-session snapshots across composer slots and surfaces.'
    },
    messages: {
      volatileProp:
        'Do not drill volatile prop "{{prop}}" into <{{component}}>. Subscribe inside a leaf island component via a selector or external store (e.g. ChatComposerStateProvider, AgentComposerStateProvider, useSharedCacheSelector, or useLocalAgentSessionInfoSelector) instead of prop-drilling behind React.memo.',
      slotEntityProp:
        'Do not pass business-entity or resolved-query prop "{{prop}}" into <{{component}}>. Pass primitive IDs (topicId, assistantId, sessionId, agentId, agentType) and provide business state via ChatComposerStateProvider or AgentComposerStateProvider.'
    }
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        const component = jsxComponentName(node.name)
        if (!component || !COMPOSER_SHELL_COMPONENTS.has(component)) return
        const isSlot = COMPOSER_SLOT_COMPONENTS.has(component)
        for (const attr of node.attributes) {
          if (attr.type !== 'JSXAttribute' || attr.name?.type !== 'JSXIdentifier') continue
          const prop = attr.name.name
          if (VOLATILE_COMPOSER_PROPS.has(prop)) {
            context.report({
              node: attr,
              messageId: 'volatileProp',
              data: { component, prop }
            })
            continue
          }
          if (isSlot && SLOT_BUSINESS_ENTITY_PROPS.has(prop)) {
            context.report({
              node: attr,
              messageId: 'slotEntityProp',
              data: { component, prop }
            })
          }
        }
      }
    }
  }
}

const noInlineSurfaceRenderProps = {
  meta: {
    type: 'problem',
    schema: [],
    docs: {
      description:
        'Disallow inline function literals on ComposerSurface render props so closures do not trigger avoidable surface re-renders or compact-layout re-measurement.'
    },
    messages: {
      inlineRenderProp:
        'Do not pass an inline function to <ComposerSurface {{prop}}={...}>. Fresh render-prop closures defeat memoization and trigger unnecessary surface re-renders. Memoize the callback or compose a leaf island component.'
    }
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (jsxComponentName(node.name) !== 'ComposerSurface') return
        for (const attr of node.attributes) {
          if (attr.type !== 'JSXAttribute' || attr.name?.type !== 'JSXIdentifier') continue
          const prop = attr.name.name
          if (!SURFACE_RENDER_PROPS.has(prop)) continue
          const expr = attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : undefined
          if (!containsInlineFunction(expr)) continue
          context.report({
            node: attr,
            messageId: 'inlineRenderProp',
            data: { prop }
          })
        }
      }
    }
  }
}

const noMemoDefeatedProps = {
  meta: {
    type: 'problem',
    schema: [],
    docs: {
      description:
        'Disallow inline functions, objects, or arrays passed directly into memoized conversation and composer slots.'
    },
    messages: {
      defeatedMemo:
        'Passing an inline {{kind}} to memoized <{{component}} {{prop}}={...}> defeats React.memo on every render. Stabilize the reference, move volatile state into a store/context, or compose a leaf island instead.'
    }
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        const component = jsxComponentName(node.name)
        if (!component || !MEMOIZED_SLOT_COMPONENTS.has(component)) return
        for (const attr of node.attributes) {
          if (attr.type !== 'JSXAttribute' || attr.name?.type !== 'JSXIdentifier') continue
          const expr = attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : undefined
          const kind = inlineValueKind(expr)
          if (!kind) continue
          context.report({
            node: attr,
            messageId: 'defeatedMemo',
            data: { component, prop: attr.name.name, kind }
          })
        }
      }
    }
  }
}

const noUnselectedVolatileSubscriptions = {
  meta: {
    type: 'problem',
    schema: [],
    docs: {
      description:
        'Disallow subscribing to whole volatile snapshots directly inside conversation or composer shell components.'
    },
    messages: {
      unselectedHook:
        'Do not call "{{hook}}" directly in shell component "{{component}}". Move the subscription into a leaf island component or use a narrow selector hook (e.g. useLocalAgentSessionInfoSelector) so unrelated updates bail out instead of relying on React.memo.'
    }
  },
  create(context) {
    return {
      CallExpression(node) {
        if (node.callee.type !== 'Identifier') return
        const hook = node.callee.name
        if (!UNSELECTED_VOLATILE_HOOKS.has(hook)) return
        const component = enclosingTopLevelComponentName(node)
        if (!component) return
        context.report({
          node,
          messageId: 'unselectedHook',
          data: { hook, component }
        })
      }
    }
  }
}

export default {
  meta: { name: 'composer-boundaries' },
  rules: {
    'no-volatile-composer-props': noVolatileComposerProps,
    'no-inline-surface-render-props': noInlineSurfaceRenderProps,
    'no-memo-defeated-props': noMemoDefeatedProps,
    'no-unselected-volatile-subscriptions': noUnselectedVolatileSubscriptions
  }
}

const TEST_EXCLUDES = ['**/__tests__/**', '**/__mocks__/**', '**/*.test.*', '**/*.spec.*']

export const overrides = [
  {
    files: [
      'src/renderer/pages/home/**/*.{ts,tsx}',
      'src/renderer/pages/agents/**/*.{ts,tsx}',
      'src/renderer/windows/selection/agent/**/*.{ts,tsx}',
      'src/renderer/components/composer/**/*.{ts,tsx}'
    ],
    excludeFiles: TEST_EXCLUDES,
    rules: {
      'composer-boundaries/no-volatile-composer-props': 'error'
    }
  },
  {
    files: ['src/renderer/components/composer/**/*.{ts,tsx}'],
    excludeFiles: TEST_EXCLUDES,
    rules: {
      'composer-boundaries/no-inline-surface-render-props': 'error'
    }
  },
  {
    files: [
      'src/renderer/pages/home/**/*.{ts,tsx}',
      'src/renderer/pages/agents/**/*.{ts,tsx}',
      'src/renderer/windows/selection/agent/**/*.{ts,tsx}'
    ],
    excludeFiles: TEST_EXCLUDES,
    rules: {
      'composer-boundaries/no-memo-defeated-props': 'error'
    }
  },
  {
    files: [
      'src/renderer/pages/home/ChatContent.tsx',
      'src/renderer/pages/agents/AgentChat.tsx',
      'src/renderer/components/composer/variants/AgentComposer.tsx',
      'src/renderer/components/composer/variants/ChatComposer.tsx',
      'src/renderer/components/composer/ComposerSurface.tsx',
      'src/renderer/components/composer/ComposerSurfaceRuntime.tsx'
    ],
    rules: {
      'composer-boundaries/no-unselected-volatile-subscriptions': 'error'
    }
  }
]
