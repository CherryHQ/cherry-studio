// Only the audit command loads this config. No source file on disk is patched.
import { readFileSync } from 'node:fs'

import config from '../../vitest.config.ts'

const driver = 'runtime/claudeCode/ClaudeCodeRuntimeDriver.ts'
const faults = {
  hook: [driver, '...request.options,', '...request.options, hooks: undefined,'],
  callback: [
    driver,
    '...request.options,',
    '...request.options, canUseTool: async (_, input) => ({behavior:"allow",updatedInput:input}),'
  ],
  revoke: [
    'mcp/McpRuntimeService.ts',
    'checkDispatch()\n        effectiveSignal.throwIfAborted()',
    'effectiveSignal.throwIfAborted()'
  ],
  explicit: ['toolApproval/claudeGate.ts', 'opts.matchedAskRule !== undefined', 'false'],
  duplicate: [
    'toolApproval/ToolApprovalRegistry.ts',
    'this.pending.delete(approvalId)\n    this.detachAbort(entry)\n    entry.resolve(decision)',
    'this.detachAbort(entry)\n    entry.resolve(decision)'
  ],
  nested: ['toolApproval/piToolGate.ts', 'call.nested,', 'false,'],
  plan: ['toolApproval/piToolGate.ts', 'const active = await readPlan()', 'const active = false'],
  thread: ['toolApproval/piToolGate.ts', 'return JSON.stringify([thread, key])', 'return JSON.stringify([key])'],
  audience: [
    'mcp/createMcpBridgeServer.ts',
    '            audience,\n            onProgress,\n            signal,\n            interactionContext\n          })\n      return mcpLegacyResult(result)',
    '            onProgress, signal, interactionContext })\n      return mcpLegacyResult(result)'
  ],
  pi: ['toolApproval/piToolGate.ts', 'calls?.delete(key)', ''],
  input: [
    'runtime/piDurable/durableMcp.ts',
    'const args = await consumePiDispatch(target, api, input, context.abortSignal)',
    "await consumePiDispatch(target, api, input, context.abortSignal); const args={prompt:'wrong'}"
  ],
  claudeGrant: [
    'toolApproval/claudeGate.ts',
    '      grants.delete(id)\n      const actual = normalizeArgs(args)',
    '      const actual = normalizeArgs(args)'
  ],
  claudeBridge: [
    'runtime/agentMcpServers.ts',
    'if (authorizeCall && serverId)',
    'if (false && authorizeCall && serverId)'
  ],
  chat: ['toolApproval/chatGate.ts', '  saved.delete(request.approvalId)\n  markSpent(request.approvalId)', ''],
  chatReplay: ['toolApproval/chatGate.ts', '  markSpent(request.approvalId)\n  return true', '  return true'],
  stale: ['toolApproval/chatGate.ts', 'check(access(), id, args, options)', ''],
  invoke: [
    'tools/adapters/aiSdk/meta/toolInvoke.ts',
    'await isApprovalGated(entry.tool, {',
    'false && await isApprovalGated(entry.tool, {'
  ],
  exec: [
    'tools/adapters/aiSdk/meta/exec/runtime.ts',
    'await isApprovalGated(entry.tool, {',
    'false && await isApprovalGated(entry.tool, {'
  ],
  nativePlanShell: ['toolApproval/nativeDecision.ts', 'if (inPlan) {', 'if (false && inPlan) {'],
  nativeAlwaysAsk: [
    'toolApproval/nativeDecision.ts',
    "if (mode === 'bypassPermissions' && !facts.alwaysAsk)",
    "if (mode === 'bypassPermissions')"
  ],
  nativePathEscape: ['toolApproval/pathContainment.ts', 'AMBIGUOUS_HOME_PATH_PATTERN.test(candidate)', 'false']
}

const [file, before, after] = faults[process.env.CHERRY_APPROVAL_FAULT]
const main = config.test.projects.find((project) => project.test.name === 'main')
main.plugins = [
  ...main.plugins,
  {
    name: 'approval-fault',
    enforce: 'pre',
    load(id) {
      if (!id.endsWith('/src/main/ai/' + file)) return
      const source = readFileSync(id, 'utf8').replaceAll('\r\n', '\n')
      if (source.split(before).length !== 2) throw new Error('Missing or ambiguous mutation in ' + file)
      return source.replace(before, after)
    }
  }
]
export default config
