import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/cli.ts', 'src/commands.ts', 'src/index.ts', 'src/tools.ts', 'src/archiveWorker.mjs'],
  format: ['esm'],
  platform: 'node',
  dts: true,
  deps: { alwaysBundle: [/^@anthropic-ai\/claude-agent-sdk(?:\/|$)/] },
  copy: [
    {
      from: 'node_modules/@anthropic-ai/claude-agent-sdk/LICENSE.md',
      to: 'dist',
      rename: 'LICENSE-claude-agent-sdk.md'
    }
  ],
  clean: true
})
