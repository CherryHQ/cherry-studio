export const overrides = [
  {
    files: ['src/**/*.{ts,tsx,js,jsx}'],
    excludeFiles: ['src/**/__tests__/**', 'src/**/__mocks__/**', 'src/**/*.test.*', 'src/preload/**'],
    rules: {
      'syntax/no-restricted-syntax': [
        process.env.CI ? 'error' : 'warn',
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
