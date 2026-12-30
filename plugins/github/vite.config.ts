import { definePluginConfig } from '@cherrystudio/plugin-cli/vite'

export default definePluginConfig({
  server: 'src/server/official.ts',
  workers: { summary: 'src/worker/ReviewSummary.tsx' },
  page: { react: 'src/ui/GitHubApp.tsx' }
})
