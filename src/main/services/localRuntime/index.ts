export { prepareAntigravityLaunch } from './antigravity'
export { authenticateViaCli, type CliAuthCommandSpec, type CliAuthOptions, resolveCliAuthCommand } from './cliAuth'
export { getHermesHome, resolveHermesHome } from './hermesHome'
export { LocalAgentAuthService } from './LocalAgentAuthService'
export { readCliAccount } from './localAgentAuthStatus'
export {
  detectLocalAgents,
  openLocalAgentTerminal,
  reconcileLocalAgentExecutableOverrides,
  resolveLocalAgentCli
} from './localAgentCli'
export { LocalAgentOverlayService } from './LocalAgentOverlayService'
export { selectLocalAgentModel } from './selectModel'
