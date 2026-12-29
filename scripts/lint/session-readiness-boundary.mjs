const DEPRECATED_BUSY_SHORTHANDS = new Set(['isSessionBusy', 'isSessionBusyForArchive'])

const AD_HOC_BUSY_CALLS = new Set(['isAgentSessionRuntimeBusy', 'hasAgentSessionRuntimeBackgroundWork'])
const AD_HOC_BUSY_METHODS = new Set(['hasQueuedItemsForSession'])

const READINESS_CACHE_KEY = 'AGENT_SESSION_READINESS_CACHE_KEY'

function memberName(node) {
  if (!node || node.type !== 'MemberExpression') return undefined
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') {
    return node.property.value
  }
  return undefined
}

function identifierName(node) {
  return node?.type === 'Identifier' ? node.name : undefined
}

export default {
  meta: { name: 'session-readiness' },
  rules: {
    'no-deprecated-busy-shorthand': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description:
            'Require main-process callers to pass an explicit scope to getSessionBusyState or call assertSessionEditable.'
        },
        messages: {
          deprecated:
            'Do not call `{{name}}` directly. Use `AgentSessionRuntimeService.getSessionBusyState(sessionId, { scope })` or `assertSessionEditable(sessionId)`.'
        }
      },
      create({ report }) {
        return {
          CallExpression(node) {
            const name = memberName(node.callee)
            if (!name || !DEPRECATED_BUSY_SHORTHANDS.has(name)) return
            report({ node, messageId: 'deprecated', data: { name } })
          }
        }
      }
    },
    'no-ad-hoc-busy-primitives': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description: 'Disallow stitching together low-level busy primitives outside AgentSessionRuntimeService.'
        },
        messages: {
          primitive:
            'Do not call `{{name}}` directly here. Query `AgentSessionRuntimeService.getSessionBusyState(sessionId, { scope })` instead.'
        }
      },
      create({ report }) {
        return {
          CallExpression(node) {
            const direct = identifierName(node.callee)
            if (direct && AD_HOC_BUSY_CALLS.has(direct)) {
              report({ node, messageId: 'primitive', data: { name: direct } })
              return
            }
            const method = memberName(node.callee)
            if (method && AD_HOC_BUSY_METHODS.has(method)) {
              report({ node, messageId: 'primitive', data: { name: method } })
              return
            }
            if (method === 'hasSession' && identifierName(node.callee?.object) === 'toolApprovalRegistry') {
              report({ node, messageId: 'primitive', data: { name: 'toolApprovalRegistry.hasSession' } })
            }
          }
        }
      }
    },
    'no-raw-readiness-cache': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description: 'Require renderer consumers to read session readiness through useAgentSessionReadiness.'
        },
        messages: {
          rawCache:
            'Do not read `AGENT_SESSION_READINESS_CACHE_KEY` directly. Use `useAgentSessionReadiness(sessionId)`.'
        }
      },
      create({ report }) {
        return {
          Identifier(node) {
            if (node.name !== READINESS_CACHE_KEY) return
            if (
              node.parent?.type === 'ImportSpecifier' &&
              node.parent.imported === node &&
              node.parent.local?.name === node.name
            ) {
              return
            }
            report({ node, messageId: 'rawCache' })
          }
        }
      }
    }
  }
}

const TEST_EXCLUDES = ['**/__tests__/**', '**/__mocks__/**', '**/*.test.*']
const RUNTIME_SERVICE = 'src/main/ai/agentSession/AgentSessionRuntimeService.ts'

export const overrides = [
  {
    files: ['src/main/**/*.{ts,tsx}'],
    excludeFiles: [...TEST_EXCLUDES, RUNTIME_SERVICE],
    rules: {
      'session-readiness/no-deprecated-busy-shorthand': 'error'
    }
  },
  {
    files: ['src/main/**/*.{ts,tsx}'],
    excludeFiles: [
      ...TEST_EXCLUDES,
      RUNTIME_SERVICE,
      'src/main/ai/agentSession/agentSessionRuntimeState.ts',
      'src/main/ai/toolApproval/ToolApprovalRegistry.ts',
      'src/main/ai/ComposerFollowupQueueService.ts'
    ],
    rules: {
      'session-readiness/no-ad-hoc-busy-primitives': 'error'
    }
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    excludeFiles: [...TEST_EXCLUDES, 'src/renderer/hooks/agent/useAgentSessionReadiness.ts'],
    rules: {
      'session-readiness/no-raw-readiness-cache': 'error'
    }
  }
]
