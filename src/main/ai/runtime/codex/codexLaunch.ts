import { codexCli } from '@cherrystudio/agent-runtime-codex/cli'
import type { CodexLaunch } from '@cherrystudio/agent-runtime-codex/launcher'
import { tomlModelField } from '@cherrystudio/agent-runtime/cli'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'

import { requireInstallation, resolveCliProgram } from '../cli/cliProgram'
import type { LaunchModelBinding } from '../cli/launchBinding'
import type { LocalAgentSkillMountResult } from '../localAgentSkillMount'

export const codexCliBinding = {
  profile: tomlModelField(codexCli.modelConfig.target, codexCli.modelConfig.field)
}

export async function resolveCodexLaunch(
  config: LocalAgentConfiguration,
  cwd: string,
  signal: AbortSignal,
  purpose: 'chat' | 'models' = 'chat',
  sessionId?: string,
  skillMount?: LocalAgentSkillMountResult
): Promise<
  CodexLaunch & {
    modelBinding?: LaunchModelBinding
    skillOverlayLease?: { dispose(): Promise<void> }
    skillMountFallback?: boolean
  }
> {
  const program = await resolveCliProgram(
    config,
    purpose === 'chat' ? 'session' : purpose,
    signal,
    { ...codexCliBinding, componentId: codexCli.executable },
    { sessionId, bindModel: purpose === 'chat', skillMount: purpose === 'chat' ? skillMount : undefined }
  )
  return {
    ...(program.modelBinding && { modelBinding: program.modelBinding }),
    ...(program.skillOverlayLease && { skillOverlayLease: program.skillOverlayLease }),
    ...(program.skillMountFallback && { skillMountFallback: true }),
    installation: requireInstallation(program.installation, codexCli.executable),
    cwd,
    env: program.env,
    args: program.args,
    executableOverride: config.executableOverride !== undefined,
    hasExplicitOpenAiEnvOverride: Boolean(config.env.OPENAI_API_KEY || config.env.OPENAI_BASE_URL)
  }
}
