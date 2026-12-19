const commonSelectors = [
  {
    selector: 'CallExpression[callee.object.name="console"]',
    message: '❗CherryStudio uses unified LoggerService: 📖 docs/dev/references/logging/README.md\n\n'
  },
  {
    selector: 'CallExpression[callee.property.name="registerDisposable"] > NewExpression[callee.name="Emitter"]',
    message:
      '❗Do not registerDisposable() an Emitter the service owns: stop would dispose it for good. Dispose it in onDestroy(): 📖 docs/dev/references/lifecycle/lifecycle-usage.md\n\n'
  }
]

export const overrides = [
  {
    files: ['src/**/*.{ts,tsx,js,jsx}'],
    excludeFiles: ['src/**/__tests__/**', 'src/**/__mocks__/**', 'src/**/*.test.*', 'src/preload/**'],
    rules: {
      'syntax/no-restricted-syntax': [process.env.CI ? 'error' : 'warn', ...commonSelectors]
    }
  },
  {
    files: ['src/main/ai/toolApproval/toolDecision.ts'],
    rules: {
      'syntax/no-restricted-syntax': [
        'error',
        ...commonSelectors,
        {
          selector:
            'MemberExpression[property.name=/^(external|sourceApproval|autoApprove|toolSettings|pluginId|serverId)$/], TSPropertySignature[key.name=/^(external|sourceApproval|autoApprove|toolSettings|pluginId|serverId)$/]',
          message: 'MCP approval receives access facts only. Resolve tool identity and source settings in the host.'
        }
      ]
    }
  },
  {
    files: [
      'src/main/ai/runtime/**/*.ts',
      'src/main/ai/tools/adapters/**/*.ts',
      'src/main/ai/mcp/servers/**/*.ts',
      'src/main/services/plugins/builtin/**/mcp.ts',
      'src/main/services/plugins/builtin/aiSdk.ts'
    ],
    excludeFiles: ['**/__tests__/**', '**/__mocks__/**', '**/*.test.*'],
    rules: {
      'syntax/no-restricted-syntax': [
        'error',
        ...commonSelectors,
        {
          selector:
            'ImportDeclaration[source.value=/(McpToolService|BuiltinPluginService)(\\.[cm]?[jt]s)?$/], ImportSpecifier[imported.name=/^(builtinToolAccess|pluginToolSettings|resolveMcpSourceToolSettings|resolveMcpSourceToolAccess)$/]',
          message: 'MCP adapters consume resolved access from toolApproval/mcpAccess.'
        },
        {
          selector:
            'MemberExpression[property.name=/^(autoApprove|toolSettings|sourceApproval)$/], MemberExpression[property.value=/^(autoApprove|toolSettings|sourceApproval)$/], ObjectPattern > Property[key.name=/^(autoApprove|toolSettings|sourceApproval)$/]',
          message: 'MCP preferences belong to the access resolver.'
        },
        {
          selector:
            'MemberExpression[object.name=/^(access|mcpAccess)$/][property.name=/^(external|approval)$/], BinaryExpression[left.property.name="approval"][right.value=/^(auto|prompt)$/], BinaryExpression[right.property.name="approval"][left.value=/^(auto|prompt)$/]',
          message: 'MCP consent and source restrictions belong to the shared decision.'
        },
        {
          selector:
            'Property[key.name="needsApproval"][value.type="Literal"], AssignmentExpression[left.property.name="needsApproval"][right.type="Literal"]',
          message: 'MCP tools must derive consent from the shared decision.'
        }
      ]
    }
  },
  {
    files: ['src/main/data/db/seeding/**/*.ts'],
    excludeFiles: ['src/main/data/db/seeding/**/__tests__/**', 'src/main/data/db/seeding/**/*.test.ts'],
    rules: {
      'syntax/no-restricted-syntax': [
        process.env.CI ? 'error' : 'warn',
        // Reapply the LoggerService restriction because this override replaces the src-wide rule options.
        {
          selector: 'CallExpression[callee.object.name="console"]',
          message: '❗CherryStudio uses unified LoggerService: 📖 docs/dev/references/logging/README.md\n\n'
        },
        {
          selector: 'CallExpression[callee.property.name="onConflictDoUpdate"]',
          message:
            '❗A seeder must not overwrite existing rows — use insert-if-absent (onConflictDoNothing) or scope the conflict with setWhere. If an overwrite is genuinely intended, exempt it inline with a reason.\n\n'
        }
      ]
    }
  },
  {
    files: ['src/main/**/*.{ts,tsx,js,jsx}'],
    excludeFiles: [
      'src/main/ai/agents/AgentWorkspaceStorageService.ts',
      'src/main/data/services/AgentWorkspaceService.ts',
      'src/**/__tests__/**',
      'src/**/__mocks__/**',
      'src/**/*.test.*'
    ],
    rules: {
      'syntax/no-direct-workspace-registration': 'error'
    }
  }
]

export default {
  meta: { name: 'syntax' },
  rules: {
    'no-restricted-syntax': {
      meta: {
        schema: {
          type: 'array',
          items: { type: 'object', properties: { selector: { type: 'string' }, message: { type: 'string' } } }
        },
        messages: { restricted: '{{message}}' }
      },
      create(context) {
        return Object.fromEntries(
          context.options.map(({ selector, message }) => [
            selector,
            (node) => context.report({ node, messageId: 'restricted', data: { message } })
          ])
        )
      }
    },
    'no-direct-workspace-registration': {
      meta: {
        messages: {
          direct:
            '❗Do not call agentWorkspaceService.findOrCreateByPath* directly in production code. Use agentWorkspaceStorageService.registerWorkspace() or runWithAdmittedWorkspace() so active workspace environments and storage reservations are checked outside withWriteTx.'
        }
      },
      create(context) {
        return {
          'CallExpression[callee.object.name="agentWorkspaceService"][callee.property.name=/^findOrCreateByPath/]'(
            node
          ) {
            context.report({ node, messageId: 'direct' })
          }
        }
      }
    }
  }
}
