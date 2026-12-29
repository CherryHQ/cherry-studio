import { resolveLocalAgentIconId } from '@shared/data/presets/localAgents'
import { isCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

/** `Tab.icon` descriptor prefix marking an emoji glyph (vs mini-app id / image url). */
export const TAB_ICON_EMOJI_PREFIX = 'emoji:'

/** Build a `Tab.icon` value for an assistant/agent emoji, or undefined when blank. */
export function emojiTabIcon(emoji: string | null | undefined): string | undefined {
  const glyph = emoji?.trim()
  if (isCherryIpAvatar(glyph)) return glyph
  return glyph ? `${TAB_ICON_EMOJI_PREFIX}${glyph}` : undefined
}

/** CLI artwork rendered with the same circular avatar as the agent directory. */
export const TAB_ICON_CLI_PREFIX = 'cli:'

export function cliTabIcon(id: string): string {
  return `${TAB_ICON_CLI_PREFIX}${id}`
}

/** Build a `Tab.icon` value for a local agent (preset CLI artwork or terminal fallback). */
export function localAgentTabIcon(presetId: string | undefined): string {
  return cliTabIcon(resolveLocalAgentIconId(presetId) ?? '')
}
