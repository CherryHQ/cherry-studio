function memberName(node) {
  if (!node || node.type !== 'MemberExpression') return undefined
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') {
    return node.property.value
  }
  return undefined
}

export default {
  meta: { name: 'mcp-warm' },
  rules: {
    'no-direct-warm-tools-cache': {
      meta: {
        type: 'problem',
        schema: [],
        docs: {
          description:
            'Disallow direct warmToolsCache() calls in src/main/ai outside audited bounded warmers so cold MCP servers (180s connect timeout floor) cannot stall session/turn startup.'
        },
        messages: {
          directWarm:
            'Do not call `warmToolsCache()` directly here — upstream MCP connect timeout floor is 180s and can stall session/turn startup. Use `warmAgentMcpToolCatalogs(mcpIds, { timeoutMs })` and handle pending servers lazily.'
        }
      },
      create({ report }) {
        return {
          CallExpression(node) {
            const callee = node.callee?.type === 'ChainExpression' ? node.callee.expression : node.callee
            if (memberName(callee) !== 'warmToolsCache') return
            report({ node, messageId: 'directWarm' })
          }
        }
      }
    }
  }
}

const TEST_EXCLUDES = ['**/__tests__/**', '**/__mocks__/**', '**/*.test.*']

export const overrides = [
  {
    files: ['src/main/ai/**/*.{ts,tsx}'],
    excludeFiles: [
      ...TEST_EXCLUDES,
      'src/main/ai/mcp/McpCatalogService.ts',
      'src/main/ai/runtime/agentMcpServers.ts',
      'src/main/ai/runtime/claudeCode/mcpCatalog.ts',
      'src/main/ai/tools/adapters/aiSdk/mcp/resolveAssistantMcpTools.ts'
    ],
    rules: {
      'mcp-warm/no-direct-warm-tools-cache': 'error'
    }
  }
]
