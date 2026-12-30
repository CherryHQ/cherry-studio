import type { FC } from 'react'

import type { IconComponent } from '@cherrystudio/ui/icons'
import {
  ClineCli,
  KiloCli,
  MimocodeCli,
  GooseCli,
  CodebuddyCodeCli,
  CommandCodeCli,
  DimcodeCli,
  MuseCodeCli,
  AuggieCli,
  JunieCli,
  FactoryDroidCli,
  DevinCli,
  MistralVibeCli,
  AmpCli,
  DeepagentsCli,
  DeepseekHarnessCli,
  GlmAcpAgentCli,
  GrokBuildCli,
  CortexCodeCli,
  PoolsideCli,
  AntigravityCli,
  AtomcodeCli,
  ClaudeCode,
  CursorCli,
  GithubCopilotCli,
  KimiCli,
  KiroCli,
  MakiCli,
  TraeCli,
  OpenaiCodex,
  OpenCode,
  PiCli,
  OmpCli,
  SnowCli,
  ZcodeCli,
  QoderCli,
  QwenCode
} from '@cherrystudio/ui/icons'
import { Minimax, Nousresearch, Openclaw } from '@cherrystudio/ui/icons/providers'
import { cn } from '@renderer/utils/style'
import { CodeCli } from '@shared/types/codeCli'
import {
  CLI_ICON_ARTWORK,
  CLI_ICON_INSET_SCALE,
  type CliIconAsset,
  getCliIconArtwork
} from '@shared/utils/cliIconArtwork'

import { SETTINGS_LIST_ICON_FRAME_CLASS, SETTINGS_LIST_TILE_RADIUS } from './iconDisplayConfig'

const CLI_ARTWORK_COMPONENTS: Record<CliIconAsset, IconComponent> = {
  'general/claude-code': ClaudeCode,
  'general/openai-codex': OpenaiCodex,
  'general/antigravity-cli': AntigravityCli,
  'general/open-code': OpenCode,
  'general/qwen-code': QwenCode,
  'general/kimi-cli': KimiCli,
  'general/qoder-cli': QoderCli,
  'general/github-copilot-cli': GithubCopilotCli,
  'general/pi-cli': PiCli,
  'providers/nousresearch': Nousresearch,
  'providers/openclaw': Openclaw,
  'general/deepseek-harness-cli': DeepseekHarnessCli,
  'providers/minimax': Minimax,
  'general/cline-cli': ClineCli,
  'general/kilo-cli': KiloCli,
  'general/mimocode-cli': MimocodeCli,
  'general/goose-cli': GooseCli,
  'general/codebuddy-code-cli': CodebuddyCodeCli,
  'general/command-code-cli': CommandCodeCli,
  'general/dimcode-cli': DimcodeCli,
  'general/muse-code-cli': MuseCodeCli,
  'general/auggie-cli': AuggieCli,
  'general/junie-cli': JunieCli,
  'general/factory-droid-cli': FactoryDroidCli,
  'general/devin-cli': DevinCli,
  'general/mistral-vibe-cli': MistralVibeCli,
  'general/amp-cli': AmpCli,
  'general/omp-cli': OmpCli,
  'general/snow-cli': SnowCli,
  'general/zcode-cli': ZcodeCli,
  'general/deepagents-cli': DeepagentsCli,
  'general/glm-acp-agent-cli': GlmAcpAgentCli,
  'general/grok-build-cli': GrokBuildCli,
  'general/cortex-code-cli': CortexCodeCli,
  'general/poolside-cli': PoolsideCli,
  'general/cursor-cli': CursorCli,
  'general/kiro-cli': KiroCli,
  'general/trae-cli': TraeCli,
  'general/atomcode-cli': AtomcodeCli,
  'general/maki-cli': MakiCli
}

function cliTool<T extends CodeCli>(value: T, label: string) {
  return { value, label, icon: CLI_ARTWORK_COMPONENTS[CLI_ICON_ARTWORK[value].asset] }
}

/** `label` is an i18n key; resolve it with `t()` before rendering. */
export const CLI_TOOLS = [
  cliTool(CodeCli.CLAUDE_CODE, 'code.cli_tools.claude_code'),
  cliTool(CodeCli.OPENAI_CODEX, 'code.cli_tools.openai_codex'),
  cliTool(CodeCli.ANTIGRAVITY_CLI, 'code.cli_tools.antigravity_cli'),
  cliTool(CodeCli.OPEN_CODE, 'code.cli_tools.opencode'),
  cliTool(CodeCli.QWEN_CODE, 'code.cli_tools.qwen_code'),
  cliTool(CodeCli.KIMI_CODE, 'code.cli_tools.kimi_code'),
  cliTool(CodeCli.QODER_CLI, 'code.cli_tools.qoder_cli'),
  cliTool(CodeCli.GITHUB_COPILOT_CLI, 'code.cli_tools.github_copilot_cli'),
  cliTool(CodeCli.PI, 'code.cli_tools.pi'),
  cliTool(CodeCli.OMP, 'code.cli_tools.omp'),
  cliTool(CodeCli.HERMES, 'code.cli_tools.hermes'),
  cliTool(CodeCli.OPENCLAW, 'code.cli_tools.openclaw'),
  cliTool(CodeCli.DEEPSEEK_HARNESS, 'code.cli_tools.deepseek_harness'),
  cliTool(CodeCli.MINIMAX_CODE, 'code.cli_tools.minimax_code')
] as const satisfies ReadonlyArray<{ value: CodeCli; label: string; icon: IconComponent }>

interface CliIconProps {
  id: string
  size?: number
  glyphSize?: number
  shape?: 'circle' | 'rounded'
  variant?: 'tile' | 'card'
  className?: string
}

export const CliIcon: FC<CliIconProps> = ({
  id,
  size = 28,
  glyphSize,
  shape = 'rounded',
  variant = 'tile',
  className
}) => {
  const artwork = getCliIconArtwork(id)
  const Icon = artwork && CLI_ARTWORK_COMPONENTS[artwork.asset]
  const hasTileArtwork = artwork?.tile
  const opticalViewBox = artwork?.viewBox ? { viewBox: artwork.viewBox } : {}
  const insetArtworkClass = cn(
    artwork?.insetTile && '[&>path:first-child]:hidden',
    artwork?.insetTile === 'monochrome' && '[&>path:nth-child(2)]:fill-current'
  )

  if (variant === 'card') {
    return (
      <span
        aria-hidden="true"
        data-slot="cli-icon"
        data-variant="card"
        className={cn(
          SETTINGS_LIST_ICON_FRAME_CLASS,
          'inline-flex items-center justify-center overflow-hidden bg-background text-foreground',
          !hasTileArtwork && '[--icon-neutral-background:transparent]',
          className
        )}
        style={{ width: size, height: size }}>
        {Icon ? (
          hasTileArtwork ? (
            <Icon
              {...(id === CodeCli.KIMI_CODE ? { viewBox: '20 20 81 81' } : opticalViewBox)}
              className={cn(
                'size-full overflow-hidden [&_[data-slot=cli-icon-mark]]:origin-center [&_[data-slot=cli-icon-mark]]:scale-[0.8]',
                // Center the K on the tile and keep the blue accent in place relative to it.
                id === CodeCli.KIMI_CODE
                  ? '[&_[data-slot=cli-icon-mark]]:translate-x-[9%] [&_[data-slot=cli-icon-mark]]:-translate-y-[1.5%] [&_[data-slot=cli-icon-mark]]:[transform-box:fill-box]'
                  : '[&_[data-slot=cli-icon-mark]]:[transform-box:view-box]'
              )}
              style={{ borderRadius: SETTINGS_LIST_TILE_RADIUS }}
            />
          ) : (
            <Icon
              {...opticalViewBox}
              className={cn('size-[70%]', insetArtworkClass)}
              style={glyphSize === undefined ? undefined : { width: glyphSize, height: glyphSize }}
            />
          )
        ) : (
          <span className="font-medium text-muted-foreground" style={{ fontSize: size * 0.4 }}>
            {id.charAt(0).toUpperCase()}
          </span>
        )}
      </span>
    )
  }

  // Full-bleed artwork must reach the frame so its corners are clipped.
  const artworkSize = hasTileArtwork ? size : (glyphSize ?? size * CLI_ICON_INSET_SCALE)

  return (
    <span
      aria-hidden="true"
      data-slot="cli-icon"
      data-variant="tile"
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-hidden text-foreground [--icon-neutral-background:var(--muted)] dark:[--icon-neutral-background:initial]',
        shape === 'circle' ? 'rounded-full' : 'rounded-[32%]',
        !hasTileArtwork && 'bg-muted',
        className
      )}
      style={{ width: size, height: size }}>
      {Icon ? (
        <Icon
          {...opticalViewBox}
          className={shape === 'circle' ? insetArtworkClass : undefined}
          style={{ width: artworkSize, height: artworkSize }}
        />
      ) : (
        <span className="font-medium text-muted-foreground" style={{ fontSize: size * 0.4 }}>
          {id.charAt(0).toUpperCase()}
        </span>
      )}
    </span>
  )
}
