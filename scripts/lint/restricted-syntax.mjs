// Only named imports at the wiring sites may cross this boundary. An empty entry is internal.
const mcpEntries = {
  toolDecision: {},
  nativeDecision: {},
  nativeInspection: {},
  mcpAccess: {},
  pathContainment: {
    isPathWithinAllowedRoots: ['ai/runtime/claudeCode/guardRules'],
    isPathWithinRootSync: ['ai/runtime/acp/acpPermissionPolicy']
  },
  dependencyGuard: {
    detectGlobalInstall: ['ai/runtime/claudeCode/guardRules'],
    detectMiseMutation: ['ai/runtime/claudeCode/guardRules']
  },
  userDataSqliteGuard: {
    evaluateUserDataSqliteGuard: ['ai/runtime/claudeCode/guardRules'],
    USER_DATA_SQLITE_GUARD_REASON: ['ai/runtime/claudeCode/guardRules']
  },
  commandPolicy: {
    classifyShellCommandPrograms: ['ipc/handlers/toolResult'],
    CommandCheck: ['ai/runtime/claudeCode/guardRules'],
    checkCommand: ['ai/runtime/claudeCode/guardRules'],
    CommandDialect: ['ai/runtime/claudeCode/guardRules', 'ai/agents/builtin/assistantCommandSafety'],
    CommandSemantics: ['ai/agents/builtin/assistantCommandSafety'],
    isReadOnlyCommand: ['ai/runtime/claudeCode/guardRules'],
    FileTasksCall: ['ai/newUserGuide/fileTasksOutcome', 'ai/runtime/piDurable/durableDesktop'],
    namesFileTasksScript: ['ai/runtime/piDurable/durableDesktop'],
    resolveInvocationCommands: ['ai/agents/builtin/assistantCommandSafety']
  },
  contentRule: {
    findContentQuestion: ['ai/runtime/piDurable/durableDesktop'],
    ContentRuleCall: ['ai/runtime/piDurable/durableDesktop'],
    isContentRuleOn: ['ai/runtime/piDurable/piConnectionSignature'],
    isAttachedByUser: ['ai/mcp/servers/cherryDocumentTools']
  },
  mcpApproval: {
    approveLocalAutomation: ['ai/mcp/servers/automationRepl'],
    approveLocalRedaction: ['ai/mcp/servers/redactionServer'],
    approveLocalLeasedMcpTool: ['ai/mcp/gateway/SessionMcpGateway'],
    isLocalHeadlessBuiltinToolExposed: ['ai/mcp/gateway/providers/BuiltinDomainProvider'],
    isLocalExternalMcpToolVisible: ['ai/mcp/gateway/providers/ExternalMcpProvider'],
    LocalLeasedMcpTarget: ['ai/mcp/gateway/types', 'ai/mcp/gateway/providers/BuiltinDomainProvider'],
    bindSkillRead: ['ai/mcp/servers/skills']
  },
  piToolGate: {
    createPiInteractionPorts: ['ai/runtime/piDurable/piBehaviorHost'],
    PiInteractionOptions: ['ai/runtime/piDurable/piBehaviorHost'],
    consumePiDispatch: ['ai/runtime/piDurable/durableMcp']
  },
  claudeGate: {
    createClaudeGate: ['ai/runtime/claudeCode/settingsBuilder', 'ai/runtime/claudeCode/hooks'],
    automaticMcpNames: ['ai/runtime/claudeCode/settingsBuilder']
  },
  chatGate: {
    bindChatApprovals: ['ai/runtime/aiSdk/params/buildAgentParams'],
    bindBuiltinChatTool: ['ai/tools/adapters/aiSdk/builtin/builtinPluginTools'],
    bindExternalChatTool: ['ai/tools/adapters/aiSdk/mcp/mcpTools'],
    chatTool: ['ai/tools/adapters/aiSdk/mcp/mcpTools', 'ai/tools/adapters/aiSdk/mcp/resolveAssistantMcpTools'],
    chatResource: [
      'ai/tools/adapters/aiSdk/builtin/McpResourceReadTool',
      'ai/tools/adapters/aiSdk/mcp/resolveAssistantMcpTools'
    ]
  }
}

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
    files: [
      'src/main/**/*.{ts,tsx,js,jsx}',
      'packages/agent-runtime*/src/**/*.{ts,tsx,js}',
      'plugins/*/src/**/*.{ts,tsx,js}'
    ],
    excludeFiles: ['src/main/ai/toolApproval/**', '**/__tests__/**', '**/__mocks__/**', '**/*.test.*'],
    rules: { 'syntax/private-mcp-policy': 'error' }
  },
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
    files: ['src/main/ai/toolApproval/nativeDecision.ts'],
    rules: {
      'syntax/no-restricted-syntax': [
        'error',
        ...commonSelectors,
        {
          selector:
            'MemberExpression[property.name=/^(toolName|runtime|serverId|pluginId|autoApprove|toolSettings)$/], TSPropertySignature[key.name=/^(toolName|runtime|serverId|pluginId|autoApprove|toolSettings)$/]',
          message: 'Native tool approval receives facts only. Resolve tool identity and runtime policy in the caller.'
        }
      ]
    }
  },
  {
    files: [
      'src/main/ai/runtime/**/*.{ts,tsx,js}',
      'src/main/ai/tools/adapters/**/*.{ts,tsx,js}',
      'packages/agent-runtime*/src/**/*.{ts,tsx,js}'
    ],
    excludeFiles: ['**/__tests__/**', '**/__mocks__/**', '**/*.test.*'],
    rules: { 'syntax/mcp-dispatch': 'error' }
  },
  {
    files: [
      'src/main/ai/runtime/**/*.{ts,tsx,js}',
      'src/main/ai/tools/adapters/**/*.{ts,tsx,js}',
      'packages/agent-runtime*/src/**/*.{ts,tsx,js}',
      'src/main/ai/mcp/servers/**/*.ts'
    ],
    excludeFiles: ['**/__tests__/**', '**/__mocks__/**', '**/*.test.*'],
    rules: {
      'syntax/no-restricted-syntax': [
        'error',
        ...commonSelectors,
        {
          selector:
            'Literal[value=/(^|[/])(McpToolService|PluginService|builtinPluginState)(\\.[cm]?[jt]s)?$/], ImportSpecifier[imported.name=/^(builtinToolAccess|pluginToolSettings|resolveMcpSourceToolSettings|resolveMcpSourceToolAccess)$/]',
          message: 'MCP adapters must use the bound Main gate.'
        },
        {
          selector:
            'MemberExpression[property.name=/^(autoApprove|toolSettings|sourceApproval)$/], MemberExpression[property.value=/^(autoApprove|toolSettings|sourceApproval)$/], ObjectPattern > Property[key.name=/^(autoApprove|toolSettings|sourceApproval)$/], ObjectPattern > Property[key.name="approval"][shorthand=false]',
          message: 'MCP preferences belong to the access resolver.'
        },
        {
          selector:
            'MemberExpression[object.name=/^(access|mcpAccess)$/][property.name=/^(external|approval)$/], BinaryExpression[left.name="approval"][right.value=/^(auto|prompt)$/], BinaryExpression[right.name="approval"][left.value=/^(auto|prompt)$/], BinaryExpression[left.property.name="approval"][right.value=/^(auto|prompt)$/], BinaryExpression[right.property.name="approval"][left.value=/^(auto|prompt)$/]',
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
    'mcp-dispatch': {
      meta: {
        messages: {
          raw: 'MCP runtime adapters may inspect connected metadata and track submitted tasks only. Use the bound gate for dispatch.'
        }
      },
      create(context) {
        return {
          'Literal[value=/(^|[/])(McpRuntimeService|McpTaskService)(\\.[cm]?[jt]s)?$/]'(node) {
            const member = node.parent?.parent
            if (
              member?.type === 'MemberExpression' &&
              member.object === node.parent &&
              member.parent?.type === 'CallExpression' &&
              member.parent.callee === member &&
              [
                'getConnectedServerCapabilities',
                'getConnectedServerInstructions',
                'releaseInMemoryClient',
                'coordinateInMemoryTask'
              ].includes(member.property.name)
            )
              return
            context.report({ node, messageId: 'raw' })
          }
        }
      }
    },
    'private-mcp-policy': {
      meta: {
        messages: {
          private: 'MCP access and decision modules are private to Main toolApproval. Use the bound runtime entry.'
        }
      },
      create(context) {
        const file = context.filename.replaceAll('\\', '/')
        function check(node) {
          const spec = node.source ?? node.argument ?? node.arguments?.[0]
          if (typeof spec?.value !== 'string' || !spec.value.includes('toolApproval/')) return
          const name = spec.value
            .split('/')
            .at(-1)
            .replace(/\.[cm]?[jt]s$/, '')
          if (!Object.hasOwn(mcpEntries, name)) return
          const imports = mcpEntries[name]
          if (
            node.type === 'ImportDeclaration' &&
            node.specifiers.length &&
            node.specifiers.every((item) => {
              const owners = imports[item.imported?.name]
              return Array.isArray(owners) && owners.some((owner) => file.endsWith('/src/main/' + owner + '.ts'))
            })
          )
            return
          context.report({ node, messageId: 'private' })
        }
        return {
          ImportDeclaration: check,
          ExportNamedDeclaration: check,
          ExportAllDeclaration: check,
          ImportExpression: check,
          'CallExpression[callee.name="require"]': check,
          TSImportType: check
        }
      }
    },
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
