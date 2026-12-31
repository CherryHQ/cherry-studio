import { execSync } from 'node:child_process'

if (process.env.VALIDATION_SKIP_WORKSPACE_BUILD !== 'true') {
  execSync(
    'pnpm run build:agent-runtimes && pnpm --filter @cherrystudio/provider-registry build && pnpm --filter @cherrystudio/ai-sdk-provider build && pnpm --filter @cherrystudio/model-runtime build && pnpm --filter @cherrystudio/remote-protocol build && pnpm --filter @cherrystudio/gen-ui-protocol build && pnpm --filter @cherrystudio/ui build && pnpm --filter @cherrystudio/remote-transport build && pnpm --filter @cherrystudio/system-speech build && pnpm --filter @cherrystudio/sandbox build',
    { stdio: 'inherit' }
  )
}
