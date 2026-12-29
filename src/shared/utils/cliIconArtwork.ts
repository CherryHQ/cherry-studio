import { CodeCli } from '../types/codeCli'

export const CLI_ICON_INSET_SCALE = 0.72
export const LOCAL_AGENT_TERMINAL_SCALE = 0.55

type CliIconArtwork = {
  asset: string
  tile?: true
  viewBox?: string
  insetTile?: 'hide' | 'monochrome'
}

export const CLI_ICON_ARTWORK = {
  [CodeCli.CLAUDE_CODE]: { asset: 'general/claude-code', viewBox: '15.5 33.417 88 55.75' },
  [CodeCli.OPENAI_CODEX]: { asset: 'general/openai-codex', tile: true },
  [CodeCli.ANTIGRAVITY_CLI]: { asset: 'general/antigravity-cli' },
  [CodeCli.OPEN_CODE]: { asset: 'general/open-code', viewBox: '16 16 88 88' },
  [CodeCli.QWEN_CODE]: { asset: 'general/qwen-code', viewBox: '19.372 19.573 81.288 80.848' },
  [CodeCli.KIMI_CODE]: { asset: 'general/kimi-cli', tile: true, viewBox: '20 23 77 77' },
  [CodeCli.QODER_CLI]: { asset: 'general/qoder-cli' },
  [CodeCli.GITHUB_COPILOT_CLI]: { asset: 'general/github-copilot-cli', viewBox: '16 24.958 88 70.083' },
  [CodeCli.PI]: { asset: 'general/pi-cli' },
  [CodeCli.OMP]: { asset: 'general/omp-cli' },
  [CodeCli.HERMES]: { asset: 'providers/nousresearch', tile: true },
  [CodeCli.OPENCLAW]: { asset: 'providers/openclaw', viewBox: '12 10 96 96', insetTile: 'hide' },
  [CodeCli.DEEPSEEK_HARNESS]: { asset: 'general/deepseek-harness-cli' },
  [CodeCli.MINIMAX_CODE]: { asset: 'providers/minimax', viewBox: '24 24 72 72', insetTile: 'monochrome' },
  cline: { asset: 'general/cline-cli' },
  kilo: { asset: 'general/kilo-cli' },
  mimocode: { asset: 'general/mimocode-cli' },
  goose: { asset: 'general/goose-cli' },
  'codebuddy-code': { asset: 'general/codebuddy-code-cli', tile: true },
  'command-code': { asset: 'general/command-code-cli', tile: true },
  dimagent: { asset: 'general/dimcode-cli' },
  'muse-code': { asset: 'general/muse-code-cli' },
  auggie: { asset: 'general/auggie-cli' },
  junie: { asset: 'general/junie-cli' },
  'factory-droid': { asset: 'general/factory-droid-cli' },
  devin: { asset: 'general/devin-cli' },
  'antigravity-acp': { asset: 'general/antigravity-cli' },
  'mistral-vibe': { asset: 'general/mistral-vibe-cli' },
  'amp-acp': { asset: 'general/amp-cli' },
  'pi-acp': { asset: 'general/pi-cli' },
  snow: { asset: 'general/snow-cli', tile: true },
  zcode: { asset: 'general/zcode-cli', tile: true },
  deepagents: { asset: 'general/deepagents-cli' },
  'glm-acp-agent': { asset: 'general/glm-acp-agent-cli' },
  'grok-build': { asset: 'general/grok-build-cli' },
  'cortex-code': { asset: 'general/cortex-code-cli' },
  poolside: { asset: 'general/poolside-cli' },
  cursor: { asset: 'general/cursor-cli' },
  'qoder-global': { asset: 'general/qoder-cli' },
  kiro: { asset: 'general/kiro-cli', tile: true },
  trae: { asset: 'general/trae-cli' },
  atomcode: { asset: 'general/atomcode-cli' },
  maki: { asset: 'general/maki-cli' }
} as const satisfies Record<string, CliIconArtwork>

export type CliIconAsset = (typeof CLI_ICON_ARTWORK)[keyof typeof CLI_ICON_ARTWORK]['asset']

export function getCliIconArtwork(id: string): (CliIconArtwork & { asset: CliIconAsset }) | undefined {
  return Object.hasOwn(CLI_ICON_ARTWORK, id) ? CLI_ICON_ARTWORK[id as keyof typeof CLI_ICON_ARTWORK] : undefined
}
