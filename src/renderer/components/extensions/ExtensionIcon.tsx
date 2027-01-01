import {
  Activity,
  Blocks,
  BookOpen,
  BrainCircuit,
  CalendarClock,
  Cloud,
  CodeXml,
  Database,
  Files,
  Folder,
  FolderOpen,
  GitBranch,
  Globe,
  GraduationCap,
  Image,
  LayoutTemplate,
  type LucideIcon,
  Monitor,
  NotebookPen,
  PackagePlus,
  PanelsTopLeft,
  Plug,
  WandSparkles,
  Workflow
} from 'lucide-react'
import { type ComponentType, type ReactNode, useState } from 'react'

import { Dify, Github, Kling } from '@cherrystudio/ui/icons/providers'
import braveLogo from '@renderer/assets/images/mcp/brave.svg'
import didiLogo from '@renderer/assets/images/mcp/didi.svg'
import markdownregistryLogo from '@renderer/assets/images/mcp/markdownregistry.svg'
import qverisLogo from '@renderer/assets/images/mcp/qveris.webp'
import supabirdLogo from '@renderer/assets/images/mcp/supabird.svg'
import { cn } from '@renderer/utils/style'

/** Lighter edge, then the glow behind the glyph. */
const TONES = {
  amber: 'bg-amber-400 from-amber-600',
  green: 'bg-lime-400 from-green-600',
  emerald: 'bg-emerald-400 from-emerald-600',
  teal: 'bg-teal-400 from-teal-600',
  sky: 'bg-sky-400 from-sky-600',
  indigo: 'bg-indigo-300 from-indigo-500',
  purple: 'bg-purple-300 from-purple-500',
  rose: 'bg-rose-300 from-rose-500'
} as const
export type IconTileTone = keyof typeof TONES
const TONE_NAMES = Object.keys(TONES) as IconTileTone[]

const SIZES = {
  sm: { box: 'size-8 rounded-lg', glyph: 'size-4' },
  md: { box: 'size-10 rounded-xl', glyph: 'size-5.5' },
  lg: { box: 'size-11 rounded-xl', glyph: 'size-6' }
} as const
export type IconTileSize = keyof typeof SIZES

const DIMMED = 'opacity-50 saturate-50'

/** Stable tone for an extension that has no artwork of its own. */
export function getIconTileTone(seed: string): IconTileTone {
  let hash = 0
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return TONE_NAMES[hash % TONE_NAMES.length]
}

type TileGlyph = LucideIcon | ComponentType<{ className?: string; strokeWidth?: number }>

interface IconTileProps {
  icon: TileGlyph
  tone: IconTileTone
  size?: IconTileSize
  dimmed?: boolean
}

/** White line icon on a coloured tile: the shared look of plugins and skills. */
export function IconTile({ icon: Icon, tone, size = 'md', dimmed = false }: IconTileProps) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center bg-radial-[95%_88%_at_50%_80%] to-transparent text-white saturate-75',
        SIZES[size].box,
        TONES[tone],
        dimmed && DIMMED
      )}>
      {/* `lucide-custom` opts out of the global icon colour. */}
      <Icon className={cn('lucide-custom', SIZES[size].glyph)} strokeWidth={2} />
    </span>
  )
}

/** `bleed` artwork brings its own ground; `padded` artwork needs room around it. */
type LogoFit = 'plain' | 'padded' | 'bleed'

function LogoTile({
  children,
  size = 'md',
  dimmed = false,
  fit = 'plain'
}: {
  children: ReactNode
  size?: IconTileSize
  dimmed?: boolean
  fit?: LogoFit
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center overflow-hidden',
        // Brand artwork is drawn for a light ground, so the tile stays white in dark mode.
        fit !== 'bleed' && 'border border-border-subtle bg-white text-black',
        fit === 'padded' && 'p-1',
        SIZES[size].box,
        dimmed && DIMMED
      )}>
      {children}
    </span>
  )
}

type Artwork = { icon: LucideIcon; tone: IconTileTone } | { logo: ReactNode; fit?: LogoFit }

const GIT: Artwork = { icon: GitBranch, tone: 'sky' }
const GITHUB: Artwork = { logo: <Github variant="light" className="size-full" /> }

const image = (src: string) => <img src={src} alt="" className="size-full object-cover" />

/** Artwork by plugin market entry ID or plugin ID. */
const ARTWORK: Readonly<Record<string, Artwork>> = {
  fetch: { icon: Globe, tone: 'amber' },
  flomo: { icon: NotebookPen, tone: 'emerald' },
  'brave-search': { logo: image(braveLogo) },
  filesystem: { icon: Folder, tone: 'green' },
  git: GIT,
  'cherry.git': GIT,
  github: GITHUB,
  'cherry.github': GITHUB,
  kling: { logo: <Kling variant="light" className="size-full" /> },
  memory: { icon: BrainCircuit, tone: 'teal' },
  python: { icon: CodeXml, tone: 'indigo' },
  sequentialthinking: { icon: Workflow, tone: 'purple' },
  'dify-knowledge': { logo: <Dify className="size-full" />, fit: 'bleed' },
  'nowledge-mem': { icon: Database, tone: 'emerald' },
  hypepaper: { icon: GraduationCap, tone: 'amber' },
  cloudbase: { icon: Cloud, tone: 'sky' },
  empiriolabs: { icon: WandSparkles, tone: 'rose' },
  'didi-mcp': { logo: image(didiLogo) },
  supabird: { logo: image(supabirdLogo), fit: 'padded' },
  qveris: { logo: image(qverisLogo), fit: 'bleed' },
  markdownregistry: { logo: image(markdownregistryLogo), fit: 'padded' },
  'mcp-auto-install': { icon: PackagePlus, tone: 'indigo' },
  'builtin.workspace': { icon: FolderOpen, tone: 'emerald' },
  'builtin.knowledge': { icon: BookOpen, tone: 'green' },
  'builtin.schedules': { icon: CalendarClock, tone: 'purple' },
  'builtin.extensions': { icon: Blocks, tone: 'sky' },
  'builtin.files': { icon: Files, tone: 'green' },
  'builtin.app': { icon: Activity, tone: 'rose' },
  'builtin.web-search': { icon: Globe, tone: 'amber' },
  'builtin.image-generation': { icon: Image, tone: 'rose' },
  'builtin.gen-ui': { icon: LayoutTemplate, tone: 'purple' },
  'builtin.browser': { icon: PanelsTopLeft, tone: 'amber' },
  'builtin.computer-use': { icon: Monitor, tone: 'purple' },
  'builtin.code-mate': { icon: CodeXml, tone: 'indigo' }
}

interface ExtensionIconProps {
  /** Plugin market entry ID, plugin ID or MCP server name. */
  id: string
  /** Artwork supplied by the extension; bundled artwork for `id` wins. */
  logoUrl?: string | null
  /** Glyph used when there is no artwork. */
  icon?: TileGlyph
  size?: IconTileSize
  dimmed?: boolean
}

export function ExtensionIcon({ id, logoUrl, icon = Plug, size, dimmed }: ExtensionIconProps) {
  const [failedLogo, setFailedLogo] = useState<string>()
  const artwork = Object.hasOwn(ARTWORK, id) ? ARTWORK[id] : undefined
  if (artwork && 'icon' in artwork)
    return <IconTile icon={artwork.icon} tone={artwork.tone} size={size} dimmed={dimmed} />
  if (artwork)
    return (
      <LogoTile size={size} dimmed={dimmed} fit={artwork.fit}>
        {artwork.logo}
      </LogoTile>
    )
  if (logoUrl && failedLogo !== logoUrl)
    return (
      <LogoTile size={size} dimmed={dimmed} fit="padded">
        <img
          src={logoUrl}
          alt=""
          loading="lazy"
          decoding="async"
          className="size-full object-contain [color-scheme:light]"
          onError={() => setFailedLogo(logoUrl)}
        />
      </LogoTile>
    )
  return <IconTile icon={icon} tone={getIconTileTone(id)} size={size} dimmed={dimmed} />
}
