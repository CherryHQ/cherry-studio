import { LIVE_INTERPRETER_PLUGIN_ID } from '@shared/ai/interpretation'

/** Its switch governs the interpretation session and the caption window. Both services follow it. */
export const liveInterpreterPlugin = {
  id: LIVE_INTERPRETER_PLUGIN_ID,
  aiSdk: [],
  displayName: 'Live Interpretation',
  preference: 'feature.interpretation.enabled',
  skills: [],
  runtimeOnly: false,
  mcpServers: []
} as const
