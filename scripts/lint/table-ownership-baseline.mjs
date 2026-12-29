/**
 * Audited pre-existing non-owner writes against protected core SQLite tables.
 * Each entry exempts one existing occurrence in that file; adding a new write
 * fails lint immediately. Remove entries as legacy callers migrate to owning
 * service `*Tx` methods.
 */
export const tableOwnershipBaseline = {
  'src/main/ai/runtime/claudeCode/claudeContext.ts': ['agentSessionMessageTable'],
  'src/main/data/services/AgentSessionForkService.ts': ['agentSessionMessageTable'],
  'src/main/data/services/AgentSessionMessageService.ts': [
    'agentSessionTable',
    'agentSessionTable',
    'agentSessionTable',
    'agentSessionTable',
    'agentSessionTable'
  ],
  'src/main/data/services/AiUsageRecordService.ts': ['agentSessionMessageTable'],
  'src/main/data/services/GroupService.ts': ['agentSessionTable'],
  'src/main/data/services/agentSessionMessageTree.ts': [
    'agentSessionTable',
    'agentSessionMessageTable',
    'agentSessionMessageTable',
    'agentSessionTable',
    'agentSessionTable'
  ],
  'src/main/data/services/modelDeletionEffects.ts': ['agentSessionTable'],
  'src/main/data/services/retiredAgentRuntimeMigration.ts': ['agentTable', 'agentTable']
}
