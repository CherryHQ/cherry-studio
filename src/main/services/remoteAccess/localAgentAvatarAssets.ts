import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { AgentAvatar } from '@cherrystudio/remote-protocol/agent'

import { LOCAL_AGENT_PRESETS, resolveLocalAgentIconId } from '../../../shared/data/presets/localAgents'
import {
  CLI_ICON_INSET_SCALE,
  getCliIconArtwork,
  LOCAL_AGENT_TERMINAL_SCALE
} from '../../../shared/utils/cliIconArtwork'

export const REMOTE_AGENT_AVATAR_ASSET_DIR = 'assets/remote-agent-avatars'
export const MAX_LOCAL_AGENT_AVATAR_BYTES = 45_000

type Artwork = NonNullable<ReturnType<typeof getCliIconArtwork>>
type Theme = 'light' | 'dark'

const SIZE = 96
const RADIUS = SIZE / 2
const THEMES = {
  light: { foreground: '#191919', muted: '#000000', mutedOpacity: 0.05 },
  dark: { foreground: '#e8e8e8', muted: '#ffffff', mutedOpacity: 0.1 }
}

// The same Lucide Terminal glyph used by LocalAgentIcon for custom agents.
const TERMINAL_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19h8"/><path d="m4 17 6-6-6-6"/></svg>`

export function avatarDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function getPresetArtwork(presetId: string): Artwork {
  const artwork = getCliIconArtwork(resolveLocalAgentIconId(presetId) ?? presetId)
  if (!artwork) throw new Error(`Missing Remote Agent avatar artwork for Local Agent preset: ${presetId}`)
  return artwork
}

function artworkSourcePath(iconsDir: string, artwork: Artwork, theme: Theme): string {
  const [group, name] = artwork.asset.split('/')
  const filename = `${name}.svg`
  return group === 'general' ? join(iconsDir, group, filename) : join(iconsDir, group, theme, filename)
}

export function listLocalAgentAvatarSourceFiles(iconsDir: string): string[] {
  const sources = new Set<string>()
  for (const { id } of LOCAL_AGENT_PRESETS) {
    const artwork = getPresetArtwork(id)
    sources.add(artworkSourcePath(iconsDir, artwork, 'light'))
    sources.add(artworkSourcePath(iconsDir, artwork, 'dark'))
  }
  return [...sources]
}

async function readArtwork(iconsDir: string, artwork: Artwork, theme: Theme): Promise<string> {
  const sourcePath = artworkSourcePath(iconsDir, artwork, theme)
  try {
    return await readFile(sourcePath, 'utf8')
  } catch (error) {
    if (theme !== 'dark' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const lightPath = artworkSourcePath(iconsDir, artwork, 'light')
    if (lightPath === sourcePath) throw error
    return readFile(lightPath, 'utf8')
  }
}

function normalizeArtwork(source: string, artwork: Artwork | undefined, theme: Theme): Buffer {
  const { foreground, muted, mutedOpacity } = THEMES[theme]
  let svg = source.replaceAll('currentColor', foreground)
  if (artwork?.asset === 'general/github-copilot-cli') {
    svg = svg.replaceAll('fill="black"', `fill="${foreground}"`)
  }

  if (artwork?.asset === 'general/openai-codex') {
    // Resolve Codex's prefers-color-scheme rule before passing the SVG to librsvg.
    svg = svg.replace(/<style>[\s\S]*?<\/style>/, '')
    if (theme === 'dark') svg = svg.replace(/(<rect class="codex-background"[^>]*\bfill=")white"/, '$1#161616"')
  }
  svg = svg.replace(/var\(--icon-neutral-background,\s*([^)]+)\)/g, (_match, fallback: string) =>
    theme === 'light' ? '#f2f2f2' : fallback
  )

  if (artwork?.insetTile) {
    // The raw provider SVG uses a rect where the renderer's generated SVG uses a path.
    svg = svg.replace(/(<svg\b[^>]*>\s*)<rect\b[^>]*\/>/, '$1')
    if (artwork.insetTile === 'monochrome') {
      svg = svg.replace(/(<path\b[^>]*\bfill=")[^"]+"/, `$1${foreground}"`)
    }
  }

  const scale = artwork ? (artwork.tile ? 1 : CLI_ICON_INSET_SCALE) : LOCAL_AGENT_TERMINAL_SCALE
  const dimension = SIZE * scale
  const inset = (SIZE - dimension) / 2
  const glyph = svg.replace(/<svg\b([^>]*)>/, (_match, attributes: string) => {
    let attrs = attributes.replace(/\s(?:width|height)="[^"]*"/g, '')
    if (artwork?.viewBox) attrs = attrs.replace(/\bviewBox="[^"]*"/, `viewBox="${artwork.viewBox}"`)
    return `<svg${attrs} x="${inset}" y="${inset}" width="${dimension}" height="${dimension}">`
  })
  const circle = `<circle cx="${RADIUS}" cy="${RADIUS}" r="${RADIUS}"/>`
  const background = artwork?.tile ? '' : `<g fill="${muted}" opacity="${mutedOpacity}">${circle}</g>`
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}"><clipPath id="remote-avatar-frame">${circle}</clipPath><g clip-path="url(#remote-avatar-frame)">${background}${glyph}</g></svg>`
  )
}

export async function buildLocalAgentAvatarAssets(iconsDir: string) {
  const { default: sharp } = await import('sharp')
  const assets = new Map<string, Buffer>()
  const rasterize = async (artwork: Artwork | undefined, theme: Theme) => {
    const source = artwork ? await readArtwork(iconsDir, artwork, theme) : TERMINAL_SVG
    const bytes = await sharp(normalizeArtwork(source, artwork, theme))
      .webp({ lossless: true })
      .toBuffer()
    if (bytes.length > MAX_LOCAL_AGENT_AVATAR_BYTES) {
      throw new Error(`Remote Agent avatar exceeds the byte limit: ${artwork?.asset ?? 'terminal'}`)
    }
    const digest = avatarDigest(bytes)
    assets.set(digest, bytes)
    return digest
  }
  const descriptor = async (artwork?: Artwork): Promise<AgentAvatar> => {
    const [lightDigest, darkDigest] = await Promise.all([rasterize(artwork, 'light'), rasterize(artwork, 'dark')])
    return { mediaType: 'image/webp', lightDigest, ...(darkDigest !== lightDigest && { darkDigest }) }
  }

  const fallback = await descriptor()
  const presets = await Promise.all(
    LOCAL_AGENT_PRESETS.map(async ({ id }) => [id, await descriptor(getPresetArtwork(id))] as const)
  )
  return { manifest: { fallback, presets: Object.fromEntries(presets) }, assets }
}
