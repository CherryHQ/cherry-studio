import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { minimaxCli } from './cli'

export { readMiniMaxSubscriptionUsage } from './accountUsage'

function minimaxModelId(model: string) {
  const slash = model.indexOf('/')
  return slash > 0
    ? 'm:' + encodeURIComponent(model.slice(0, slash)) + ':' + encodeURIComponent(model.slice(slash + 1)) + ':v:'
    : model
}

export const minimaxPreset = {
  id: minimaxCli.id,
  protocol: {
    bind: () => ({
      describeCommand({ name, description }) {
        // MiniMax's ACP Skill catalog prefixes its descriptions with [Skill].
        const marker = '[Skill]'
        if (description === marker || description.startsWith(`${marker} `)) {
          return { skill: true, description: description.slice(marker.length).trimStart() }
        }
        if (name === 'compact') return { argsAsMessage: true }
        return undefined
      }
    })
  } satisfies AcpHarnessAdapter,
  catalogId: minimaxModelId,
  profile: { format: 'yaml', target: 'minimax-config', path: ['defaultModel'] }
} as const
