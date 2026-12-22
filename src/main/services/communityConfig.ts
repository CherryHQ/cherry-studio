import { app } from 'electron'
import * as z from 'zod'

const responseSchema = z.object({ configs: z.record(z.string(), z.unknown()) })
let pending: Promise<Record<string, unknown>> | undefined

// Only share in-flight reads. Public product config is fetched before a privacy choice.
export function getCommunityConfigs() {
  return (pending ??= loadConfigs().finally(() => {
    pending = undefined
  }))
}

async function loadConfigs() {
  const port = import.meta.env.CHERRY_ANALYTICS_LAB_ENABLED === 'true' ? 39843 : 3378
  const origin = app.isPackaged ? 'https://api.cherry-ai.com' : `http://127.0.0.1:${port}`
  const response = await fetch(`${origin}/api/configs?product=community`, {
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(1800)
  })
  if (!response.ok) throw new Error('Community configuration unavailable')
  return responseSchema.parse(await response.json()).configs
}
