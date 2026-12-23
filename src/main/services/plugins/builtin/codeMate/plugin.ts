import { CODE_CLI_TOOL_PRESETS } from '@shared/data/presets/codeCliTools'

// Bundled components keep their existing resource and wire identities across upgrades.
export const cliSkills = CODE_CLI_TOOL_PRESETS.flatMap(({ skillFolderName, skillNamespace }) =>
  skillFolderName && skillNamespace ? [{ folder: skillFolderName, namespace: skillNamespace }] : []
)

export const codeMatePlugin = {
  id: 'builtin.code-mate',
  displayName: 'Code Mate',
  skills: cliSkills.map(({ folder }) => folder),
  mcpServers: [],
  runtimeOnly: false
} as const
