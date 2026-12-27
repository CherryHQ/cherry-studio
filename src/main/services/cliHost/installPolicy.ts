import { application } from '@application'
import { antigravityInstaller } from '@cherrystudio/agent-runtime-antigravity-acp/cli'
import { claudeSelfUpgrade } from '@cherrystudio/agent-runtime-claude-code/cli'
import { codeBuddyCli } from '@cherrystudio/agent-runtime-codebuddy-acp/cli'
import { dshCli } from '@cherrystudio/agent-runtime-deepseek-harness-acp/cli'
import { hermesCli, hermesInstaller } from '@cherrystudio/agent-runtime-hermes-acp/cli'
import { kiroCli, kiroInstaller } from '@cherrystudio/agent-runtime-kiro-acp/cli'
import { openClawCli } from '@cherrystudio/agent-runtime-openclaw-acp/cli'
import { openCodeSelfUpgrade } from '@cherrystudio/agent-runtime-opencode-acp/cli'
import { traeCli, traeInstall } from '@cherrystudio/agent-runtime-trae-acp/cli'
import { vibeCli, vibeInstall } from '@cherrystudio/agent-runtime-vibe-acp/cli'
import type { CliInstaller, CliInstallPlan, CliSelfUpgrade } from '@cherrystudio/agent-runtime/cli'
import { LOCAL_AGENT_WEB_UI_IDS } from '@shared/types/managedTool'

const makiInstaller = {
  executable: 'maki',
  script(platform) {
    return platform === 'win32'
      ? {
          manager: 'script',
          command: 'powershell.exe',
          args: [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "$ErrorActionPreference = 'Stop'; irm https://maki.sh/install.ps1 | iex"
          ]
        }
      : {
          manager: 'script',
          command: 'bash',
          args: ['-o', 'pipefail', '-c', 'curl -fsSL https://maki.sh/install.sh | sh']
        }
  },
  removal: { kind: 'file', identity: /\bmaki\b/i }
} satisfies CliInstaller

export const presetInstallRecipe: ReadonlyMap<string, (platform: string) => CliInstallPlan | undefined> = new Map<
  string,
  (platform: string) => CliInstallPlan | undefined
>([
  [kiroCli.id, kiroInstaller.script],
  ['maki', makiInstaller.script],
  [traeCli.id, traeInstall],
  [vibeCli.id, vibeInstall]
])

export const cliInstallers: ReadonlyMap<string, CliInstaller & { file?: () => string }> = new Map<
  string,
  CliInstaller & { file?: () => string }
>([
  [
    kiroInstaller.executable,
    { ...kiroInstaller, file: () => application.getPath('external.acp.bin', kiroInstaller.executable) }
  ],
  [
    makiInstaller.executable,
    { ...makiInstaller, file: () => application.getPath('external.acp.bin', makiInstaller.executable) }
  ],
  [
    antigravityInstaller.executable,
    { ...antigravityInstaller, file: () => application.getPath('external.antigravity.cli.file') }
  ],
  [hermesInstaller.executable, hermesInstaller]
])

export const cliSelfUpgraders: ReadonlyMap<string, CliSelfUpgrade> = new Map<string, CliSelfUpgrade>([
  [claudeSelfUpgrade.executable, claudeSelfUpgrade],
  [openCodeSelfUpgrade.executable, openCodeSelfUpgrade],
  ...[...cliInstallers.values()].flatMap(
    (installer): Array<[string, CliSelfUpgrade]> =>
      installer.upgrade ? [[installer.executable, { executable: installer.executable, ...installer.upgrade }]] : []
  )
])

export function isAgentHostRunning(presetId: string): boolean {
  const webUiId = LOCAL_AGENT_WEB_UI_IDS.find((id) => id === presetId)
  if (webUiId && application.get('LocalAgentWebUiService').isRunning(webUiId)) return true
  switch (presetId) {
    case openClawCli.id:
      return application.get('OpenClawService').isRunning()
    case dshCli.id:
      return application.get('DeepSeekHarnessService').isRunning()
    case codeBuddyCli.id:
      return application.get('CodeBuddyWebUiService').isRunning()
    case hermesCli.id:
      return application.get('HermesDashboardService').isRunning()
  }
  return false
}

export async function stopAgentHostForUninstall(presetId: string): Promise<boolean> {
  switch (presetId) {
    case openClawCli.id:
      return (await application.get('OpenClawService').stopGateway({ requirePortFree: true })).success
    case dshCli.id:
      await application.get('DeepSeekHarnessService').stop()
      break
    case codeBuddyCli.id:
      await application.get('CodeBuddyWebUiService').stop()
      break
    case hermesCli.id:
      await application.get('HermesDashboardService').stop()
      break
  }
  return true
}

export async function customRemoval(executable: string) {
  if (executable !== traeCli.executable) return undefined
  const { traeRemoval } = await import('@cherrystudio/agent-runtime-trae-acp/installer')
  return (path: string, env: Record<string, string>, run: Parameters<typeof traeRemoval>[3]) =>
    traeRemoval(
      path,
      env,
      {
        bin: application.getPath('external.acp.bin'),
        installation: application.getPath('external.trae.installation')
      },
      run
    )
}
