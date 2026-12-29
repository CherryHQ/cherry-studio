const SUBSCRIPTION_METHODS = new Set(['onToolsCacheUpdated', 'onCatalogChanged', 'onResourceUpdated'])
const CONNECTING_HOT_PATH_METHODS = new Set(['getServerCapabilities', 'getServerVersion'])
const CACHE_ACCESS_METHODS = new Set(['getShared', 'setShared', 'deleteShared', 'hasShared'])

function unwrapChain(node) {
  return node?.type === 'ChainExpression' ? node.expression : node
}

function memberName(node) {
  const target = unwrapChain(node)
  if (!target || target.type !== 'MemberExpression') return undefined
  if (!target.computed && target.property.type === 'Identifier') return target.property.name
  if (target.computed && target.property.type === 'Literal' && typeof target.property.value === 'string') {
    return target.property.value
  }
  return undefined
}

function isMcpRuntimeServiceGet(node) {
  const call = unwrapChain(node)
  if (!call || call.type !== 'CallExpression') return false
  if (memberName(call.callee) !== 'get') return false
  const first = call.arguments?.[0]
  return first?.type === 'Literal' && first.value === 'McpRuntimeService'
}

function startsWithMcpToolsCachePrefix(node) {
  if (!node) return false
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value.startsWith('mcp.tools.')
  }
  if (node.type === 'TemplateLiteral') {
    const first = node.quasis?.[0]?.value?.raw
    return typeof first === 'string' && first.startsWith('mcp.tools.')
  }
  return false
}

function hasObjectProperty(obj, name) {
  if (!obj || obj.type !== 'ObjectExpression') return false
  return obj.properties.some(
    (prop) =>
      prop.type === 'Property' &&
      !prop.computed &&
      ((prop.key.type === 'Identifier' && prop.key.name === name) ||
        (prop.key.type === 'Literal' && prop.key.value === name))
  )
}

function hasStringProperty(obj, name, value) {
  if (!obj || obj.type !== 'ObjectExpression') return false
  return obj.properties.some(
    (prop) =>
      prop.type === 'Property' &&
      !prop.computed &&
      ((prop.key.type === 'Identifier' && prop.key.name === name) ||
        (prop.key.type === 'Literal' && prop.key.value === name)) &&
      prop.value?.type === 'Literal' &&
      prop.value.value === value
  )
}

function isMcpRuntimeServiceReceiver(node, aliases) {
  const target = unwrapChain(node)
  if (isMcpRuntimeServiceGet(target)) return true
  return target?.type === 'Identifier' && aliases.has(target.name)
}

export default {
  meta: { name: 'mcp-contract' },
  rules: {
    'no-connecting-mcp-in-hot-path': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description:
            'Disallow connecting MCP metadata queries on agent runtime, tool adapter, and approval hot paths.'
        },
        messages: {
          connecting:
            'Do not call `{{name}}()` on session/turn/approval hot paths — it can open an upstream MCP connection (180s timeout floor). Read cached/connected state (`McpCatalogService.listTools`, `getConnectedServerCapabilities`, `getConnectedServerInstructions`) instead.'
        }
      },
      create({ report }) {
        const runtimeAliases = new Set()
        return {
          VariableDeclarator(node) {
            if (node.id?.type !== 'Identifier') return
            if (isMcpRuntimeServiceGet(node.init)) runtimeAliases.add(node.id.name)
            else runtimeAliases.delete(node.id.name)
          },
          AssignmentExpression(node) {
            if (node.left?.type !== 'Identifier') return
            if (isMcpRuntimeServiceGet(node.right)) runtimeAliases.add(node.left.name)
            else runtimeAliases.delete(node.left.name)
          },
          CallExpression(node) {
            const callee = unwrapChain(node.callee)
            const name = memberName(callee)
            if (!name) return
            if (CONNECTING_HOT_PATH_METHODS.has(name)) {
              // Explicit `connected-only` version lookups never open an upstream MCP connection.
              if (name === 'getServerVersion' && hasStringProperty(node.arguments?.[1], 'mode', 'connected-only')) {
                return
              }
              report({ node, messageId: 'connecting', data: { name } })
              return
            }
            if (
              name === 'listTools' &&
              callee?.type === 'MemberExpression' &&
              isMcpRuntimeServiceReceiver(callee.object, runtimeAliases)
            ) {
              report({ node, messageId: 'connecting', data: { name: 'McpRuntimeService.listTools' } })
            }
          }
        }
      }
    },
    'no-raw-mcp-tools-cache': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description:
            'Require main-process reads/writes of `mcp.tools.*` shared cache to go through McpCatalogService so audience and disabled-tool filtering cannot be bypassed.'
        },
        messages: {
          rawCache:
            'Do not access the `mcp.tools.*` shared cache directly outside McpCatalogService. Use `McpCatalogService.listTools(serverId, { audience, includeDisabled })` so audience and disabled-tool rules are enforced.'
        }
      },
      create({ report }) {
        return {
          CallExpression(node) {
            const name = memberName(node.callee)
            if (!name || !CACHE_ACCESS_METHODS.has(name)) return
            if (startsWithMcpToolsCachePrefix(node.arguments?.[0])) {
              report({ node, messageId: 'rawCache' })
            }
          }
        }
      }
    },
    'require-call-tool-timeout': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description:
            'Require MCP SDK client.callTool() forwarding calls to pass an explicit `timeout` option (e.g. `MCP_FORWARDING_TIMEOUT_MS`) so the SDK default 60s timer does not silently kill long-running or approval-gated calls.'
        },
        messages: {
          missingTimeout:
            'Pass an explicit `timeout` option (such as `MCP_FORWARDING_TIMEOUT_MS`) to MCP SDK `client.callTool(...)` so the SDK default 60s timer cannot silently abort long-running or approval-gated tool calls.'
        }
      },
      create({ report }) {
        return {
          CallExpression(node) {
            if (memberName(node.callee) !== 'callTool') return
            const [params, options] = node.arguments ?? []
            // McpRuntimeService.callTool({ serverId, ... }) owns per-server timeout policy internally.
            if (hasObjectProperty(params, 'serverId')) return
            if (!options) {
              report({ node, messageId: 'missingTimeout' })
              return
            }
            if (
              options.type === 'ObjectExpression' &&
              !hasObjectProperty(options, 'timeout') &&
              !options.properties.some((prop) => prop.type === 'SpreadElement')
            ) {
              report({ node, messageId: 'missingTimeout' })
            }
          }
        }
      }
    },
    'no-discarded-mcp-subscription': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description:
            'Disallow discarding the Disposable returned by McpCatalogService/McpRuntimeService event subscriptions.'
        },
        messages: {
          discarded:
            'Do not discard the Disposable returned by `{{name}}()`. Store it for teardown or pass it to `registerDisposable(...)` to prevent listener leaks.'
        }
      },
      create({ report }) {
        return {
          ExpressionStatement(node) {
            const expr = unwrapChain(node.expression)
            if (!expr || expr.type !== 'CallExpression') return
            const name = memberName(expr.callee)
            if (!name || !SUBSCRIPTION_METHODS.has(name)) return
            report({ node: expr, messageId: 'discarded', data: { name } })
          }
        }
      }
    }
  }
}

const TEST_EXCLUDES = ['**/__tests__/**', '**/__mocks__/**', '**/*.test.*', '**/*.spec.*']

export const overrides = [
  {
    files: [
      'src/main/ai/runtime/**/*.{ts,tsx}',
      'src/main/ai/toolApproval/**/*.{ts,tsx}',
      'src/main/ai/tools/**/*.{ts,tsx}'
    ],
    excludeFiles: TEST_EXCLUDES,
    rules: {
      'mcp-contract/no-connecting-mcp-in-hot-path': 'error'
    }
  },
  {
    files: ['src/main/**/*.{ts,tsx}'],
    excludeFiles: [...TEST_EXCLUDES, 'src/main/ai/mcp/McpCatalogService.ts'],
    rules: {
      'mcp-contract/no-raw-mcp-tools-cache': 'error'
    }
  },
  {
    files: ['src/main/ai/**/*.{ts,tsx}', 'packages/agent-runtime-pi/src/**/*.{ts,tsx}'],
    excludeFiles: [...TEST_EXCLUDES, 'src/main/ai/mcp/McpRuntimeService.ts', 'src/main/ai/mcp/connections/**'],
    rules: {
      'mcp-contract/require-call-tool-timeout': 'error'
    }
  },
  {
    files: ['src/main/**/*.{ts,tsx}'],
    excludeFiles: TEST_EXCLUDES,
    rules: {
      'mcp-contract/no-discarded-mcp-subscription': 'error'
    }
  }
]
