import { globSync } from 'node:fs'
import { relative } from 'node:path'

import { type Node, SyntaxKind } from '@typescript/native/ast'
import * as ts from '@typescript/native/ast/is'
import {
  API,
  ModuleResolutionKind,
  ModuleKind,
  SymbolFlags,
  type Symbol,
  isStringLiteralType
} from '@typescript/native/sync'
import { expect, it } from 'vitest'

const runtime = /^(src\/main\/ai\/(runtime|tools|mcp|toolApproval)\/|packages\/agent-runtime|plugins\/)/
const approval = 'src/main/ai/toolApproval/'
const protectedModules = new Set([
  'toolDecision',
  'nativeDecision',
  'nativeInspection',
  'pathContainment',
  'mcpAccess',
  'mcpApproval',
  'claudeGate',
  'chatGate',
  'piToolGate'
])
const access = new Set([
  'builtinToolAccess',
  'resolveMcpSourceSkillAccess',
  'toMcpToolAccess',
  'resolveMcpSourceToolSettings'
])
const dispatch = new Set([
  'callTool',
  'callToolOrTask',
  'callToolWithTaskSupport',
  'forwardRequest',
  'getResource',
  'readResource',
  'bindDispatch',
  'respondToolApproval',
  'applyToolApprovalDecisions'
])
const local = (file: string) => relative(process.cwd(), file).replaceAll('\\', '/')

// Resolve repository aliases and barrels without loading the Electron and SDK declaration graphs.
function inventory(files: string[]) {
  using api = new API()
  const paths = api.parseConfigFile('tsconfig.node.json').options.paths
  const program = api.createProgram(files, {
    paths,
    noResolve: true,
    noLib: true,
    types: [],
    allowJs: true,
    moduleResolution: ModuleResolutionKind.Bundler,
    module: ModuleKind.ESNext
  })
  const checker = program.getProject().checker
  const graph: Record<string, Set<string>> = {}
  const aliases = (symbol: Symbol) => (symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol)
  function gate(symbol?: Symbol, caller?: string) {
    if (!symbol) return
    const target = aliases(symbol)
    const declaration = target.valueDeclaration?.resolve()
    if (!declaration || !ts.isFunctionDeclaration(declaration)) return
    const path = local(declaration.getSourceFile().fileName)
    if (path === caller) return
    const moduleName = path.slice(approval.length, -3)
    return path.startsWith(approval) && protectedModules.has(moduleName) ? moduleName + '.' + target.name : undefined
  }
  for (const file of files) {
    const sf = program.getSourceFile(file)!
    const caller = local(file)
    const edges = new Set<string>()
    const moduleSymbol = checker.getSymbolAtLocation(sf)
    if (moduleSymbol && !caller.startsWith(approval)) {
      for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
        const source = gate(symbol)
        if (source) edges.add('export ' + source)
      }
    }
    function visit(node: Node) {
      if (ts.isCallExpression(node)) {
        const fn = node.expression
        if (ts.isIdentifier(fn) || ts.isPropertyAccessExpression(fn)) {
          const id = checker.getSymbolAtLocation(ts.isIdentifier(fn) ? fn : fn.name)
          const source = gate(id, caller)
          if (source) edges.add(source)
          const name = id && aliases(id).name
          if (name && (access.has(name) || name === 'createMcpBridgeServer')) edges.add(name)
        }
        if (runtime.test(caller) && node.arguments[0] && !ts.isStringLiteralLikeNode(node.arguments[0])) {
          if (fn.kind === SyntaxKind.ImportKeyword || (ts.isIdentifier(fn) && fn.text === 'require'))
            edges.add('dynamic module')
          if (
            ts.isPropertyAccessExpression(fn) &&
            ['get', 'getExisting'].includes(fn.name.text) &&
            ts.isIdentifier(fn.expression)
          ) {
            const receiver = checker.getSymbolAtLocation(fn.expression)
            if (receiver && aliases(receiver).name === 'application') edges.add('dynamic service')
          }
        }
      }
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const receiver = checker.getSymbolAtLocation(node.expression)
        const owner = receiver && aliases(receiver).name
        if (owner === 'mcpToolService') edges.add('settings.' + node.name.text)
        if (
          owner === 'toolApprovalRegistry' &&
          ['dispatch', 'register', 'reevaluate', 'abort'].includes(node.name.text)
        )
          edges.add('registry.' + node.name.text)
      }
      // Include method references handed to callbacks, not just direct calls.
      const key = ts.isPropertyAccessExpression(node)
        ? node.name
        : ts.isElementAccessExpression(node)
          ? node.argumentExpression
          : ts.isBindingElement(node)
            ? (node.propertyName ?? node.name)
            : undefined
      if (key) {
        const name =
          runtime.test(caller) && ts.isElementAccessExpression(node) && ts.isIdentifier(key)
            ? checker.getTypeAtLocation(key)
            : undefined
        const method =
          name && isStringLiteralType(name)
            ? name.value
            : ts.isIdentifier(key) || ts.isStringLiteralLikeNode(key)
              ? key.text
              : undefined
        if (method && dispatch.has(method)) edges.add(method)
      }
      node.forEachChild(visit)
    }
    visit(sf)
    if (edges.size) graph[caller] = edges
  }
  return Object.fromEntries(Object.entries(graph).map(([file, edges]) => [file, [...edges].sort().join(' ')]))
}

it('reviews new and missing approval, dispatch and response edges together', () => {
  const files = globSync(
    [
      'src/{main,shared,preload}/**/*.{ts,tsx,js,jsx,mts,mjs,cts,cjs}',
      '{packages,plugins}/*/src/**/*.{ts,tsx,js,jsx,mts,mjs,cts,cjs}'
    ],
    {
      exclude: [
        '**/node_modules/**',
        '**/dist/**',
        '**/__*__/**',
        '**/tests/**',
        '**/fixtures/**',
        '**/*.{test,spec,stories,d}.*'
      ]
    }
  ).map(local)
  // Each entry records a reviewed capability. A missing edge can mean a skipped gate.
  expect(inventory(files)).toEqual({
    'src/main/ai/AiService.ts': 'applyToolApprovalDecisions respondToolApproval',
    'src/main/ai/agentSession/AgentDelegationService.ts': 'respondToolApproval',
    'src/main/ai/agentSession/AgentSessionRuntimeService.ts': 'registry.dispatch',
    'src/main/ai/agents/builtin/builtinAgentCapabilities.ts': 'builtinToolAccess',
    'src/main/ai/mcp/McpCatalogService.ts': 'resolveMcpSourceSkillAccess settings.resolveExternal',
    'src/main/ai/mcp/McpRuntimeService.ts':
      'bindDispatch callTool callToolOrTask forwardRequest readResource settings.resolveExternal',
    'src/main/ai/mcp/connections/ClientMcpConnection.ts': 'callTool callToolOrTask readResource',
    'src/main/ai/mcp/createMcpBridgeServer.ts': 'callTool callToolWithTaskSupport getResource',
    'src/main/ai/mcp/mcpAppLaunch.ts': 'getResource settings.resolveExternal',
    'src/main/ai/mcp/resourcePreview.ts': 'getResource',
    'src/main/ai/mcp/servers/automationRepl.ts': 'mcpApproval.approveLocalAutomation',
    'src/main/ai/mcp/servers/skills.ts': 'getResource mcpApproval.bindSkillRead',
    'src/main/ai/mcp/tasks/McpTaskService.ts': 'callToolOrTask',
    'src/main/ai/runtime/LocalConnection.ts': 'registry.register',
    'src/main/ai/runtime/acp/acpPermissionPolicy.ts': 'pathContainment.isPathWithinRootSync',
    'src/main/ai/runtime/agentMcpServers.ts': 'createMcpBridgeServer',
    'src/main/ai/runtime/aiSdk/params/buildAgentParams.ts': 'chatGate.bindChatApprovals',
    'src/main/ai/runtime/claudeCode/ClaudeCodeRuntimeDriver.ts': 'registry.reevaluate',
    'src/main/ai/runtime/claudeCode/ClaudeCodeSessionStateService.ts': 'registry.abort',
    'src/main/ai/runtime/claudeCode/LocalClaudeConnection.ts': 'registry.register',
    'src/main/ai/runtime/claudeCode/guardRules.ts': 'pathContainment.isPathWithinAllowedRoots',
    'src/main/ai/runtime/claudeCode/hooks.ts': 'claudeGate.createClaudeGate',
    'src/main/ai/runtime/claudeCode/settingsBuilder.ts': 'claudeGate.automaticMcpNames claudeGate.createClaudeGate',
    'src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.ts': 'registry.abort registry.reevaluate',
    'src/main/ai/runtime/piDurable/durableMcp.ts': 'callTool piToolGate.consumePiDispatch',
    'src/main/ai/runtime/piDurable/piBehaviorHost.ts': 'piToolGate.createPiInteractionPorts',
    'src/main/ai/toolApproval/chatGate.ts':
      'callTool getResource mcpAccess.externalToolAccess mcpAccess.liveExternalToolAccess mcpAccess.sessionToolAccess toolDecision.authorizeTool toolDecision.toolExposure',
    'src/main/ai/toolApproval/claudeGate.ts':
      'mcpAccess.liveExternalToolAccess mcpAccess.sessionToolAccess mcpApproval.waitForMcpApproval nativeDecision.authorizeNativeTool nativeInspection.inspectShellCommand registry.register toolDecision.authorizeTool toolDecision.toolExposure',
    'src/main/ai/toolApproval/mcpAccess.ts':
      'builtinToolAccess resolveMcpSourceSkillAccess settings.resolveExternal toMcpToolAccess',
    'src/main/ai/toolApproval/mcpApproval.ts':
      'mcpAccess.sessionToolAccess mcpAccess.watchMcpRevocation registry.dispatch registry.register resolveMcpSourceSkillAccess toolDecision.authorizeTool',
    'src/main/ai/toolApproval/piToolGate.ts':
      'mcpAccess.liveExternalToolAccess mcpAccess.sessionToolAccess mcpAccess.watchMcpRevocation nativeDecision.authorizeNativeTool nativeInspection.inspectShellCommand pathContainment.isPathWithinAllowedRoots registry.register toolDecision.authorizeTool',
    'src/main/ai/tools/adapters/aiSdk/builtin/McpResourceReadTool.ts': 'chatGate.chatResource',
    'src/main/ai/tools/adapters/aiSdk/mcp/mcpTools.ts': 'chatGate.bindExternalChatTool chatGate.chatTool',
    'src/main/ai/tools/adapters/aiSdk/mcp/resolveAssistantMcpTools.ts': 'chatGate.chatResource chatGate.chatTool',
    'src/main/data/services/BuiltinPluginService.ts': 'settings.readTx settings.resolve',
    'src/main/data/services/McpAccessService.ts': 'settings.patchTx',
    'src/main/data/services/McpServerService.ts': 'settings.hydrateTx settings.patchExternalTx settings.replaceTx',
    'src/main/data/services/McpToolService.ts': 'resolveMcpSourceToolSettings',
    'src/main/features/apiGateway/McpSessionStore.ts': 'createMcpBridgeServer',
    'src/main/features/apiGateway/ModernMcpProxy.ts': 'forwardRequest',
    'src/main/features/apiGateway/routes/mcp.ts': 'createMcpBridgeServer',
    'src/main/features/browser/mcp/server.ts': 'callTool',
    'src/main/ipc/handlers/ai.ts': 'respondToolApproval',
    'src/main/services/ComputerUseApproval.ts': 'registry.dispatch registry.register',
    'src/main/services/plugins/builtin/aiSdk.ts': 'chatGate.bindBuiltinChatTool',
    'src/main/services/plugins/builtin/mcpPreferences.ts': 'builtinToolAccess',
    'src/main/services/plugins/builtinAgentPlugins.ts': 'builtinToolAccess',
    'src/main/services/remoteAccess/agentHandlers.ts': 'respondToolApproval',
    'src/shared/ai/tools/mcpSourcePolicy.ts': 'resolveMcpSourceToolSettings toMcpToolAccess'
  })
}, 30000)
