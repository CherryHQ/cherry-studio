import { application } from '@application'
import type { RuntimeLoginHost, RuntimeLoginRequest } from '@cherrystudio/agent-runtime'
import { type CliAuthCommandSpec, planCliLogin } from '@cherrystudio/agent-runtime/cli'
import { runCliLogin } from '@cherrystudio/agent-runtime/stdio'
import { prepareLocalRuntimeCliLogin } from '@main/ai/runtime/LocalRuntimeDriver'
import { spawnLocalAgentStdio } from '@main/ai/runtime/stdioProcess'
import { type LocalAgentConfiguration, localCliPresetById } from '@shared/ai/localAgent'

import { resolveLocalAgentCli } from './localAgentCli'

export type { CliAuthCommandSpec }
export type CliAuthOptions = Omit<RuntimeLoginRequest, 'methodId'>

export function resolveCliAuthCommand(presetId: string | undefined, methodId: string, options?: CliAuthOptions) {
  return planCliLogin(presetId ? localCliPresetById.get(presetId) : undefined, { methodId, ...options })
}

export async function authenticateViaCli(
  config: LocalAgentConfiguration,
  spec: CliAuthCommandSpec,
  host: RuntimeLoginHost,
  signal: AbortSignal
) {
  const launch = (await prepareLocalRuntimeCliLogin(config, spec, signal)) ?? {
    ...(await resolveLocalAgentCli(config, signal)),
    args: spec.args
  }
  let openedUrl: string | undefined
  await runCliLogin(
    { ...launch, cwd: application.getPath('cherry.bin') },
    spawnLocalAgentStdio,
    signal,
    spec.stdin,
    (prompt) => {
      host.showPrompt(prompt)
      const { url } = prompt
      if (spec.autoOpenUrl && url && url !== openedUrl) {
        openedUrl = url
        void host.openBrowser(url).catch(() => undefined)
      }
    }
  )
}
