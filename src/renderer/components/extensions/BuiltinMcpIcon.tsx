import {
  BookOpen,
  BrainCircuit,
  Car,
  CodeXml,
  Database,
  Film,
  Folder,
  Globe,
  NotebookPen,
  PackagePlus,
  Search,
  SearchCode,
  Workflow,
  Wrench
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

import { Dify } from '@cherrystudio/ui/icons/providers'
import braveLogo from '@renderer/assets/images/mcp/brave.svg'
import didiLogo from '@renderer/assets/images/mcp/didi.svg'
import qverisLogo from '@renderer/assets/images/mcp/qveris.webp'
import FallbackFavicon from '@renderer/components/icons/FallbackFavicon'
import { type BuiltinMcpServerName, BuiltinMcpServerNames, isBuiltinMcpServerName } from '@shared/utils/mcp'

const builtinMcpIcons: Partial<Record<BuiltinMcpServerName, LucideIcon>> = {
  [BuiltinMcpServerNames.flomo]: NotebookPen,
  [BuiltinMcpServerNames.qveris]: SearchCode,
  [BuiltinMcpServerNames.kling]: Film,
  [BuiltinMcpServerNames.klingCn]: Film,
  [BuiltinMcpServerNames.mcpAutoInstall]: PackagePlus,
  [BuiltinMcpServerNames.sequentialThinking]: Workflow,
  [BuiltinMcpServerNames.fetch]: Globe,
  [BuiltinMcpServerNames.memory]: BrainCircuit,
  [BuiltinMcpServerNames.filesystem]: Folder,
  [BuiltinMcpServerNames.braveSearch]: Search,
  [BuiltinMcpServerNames.difyKnowledge]: BookOpen,
  [BuiltinMcpServerNames.python]: CodeXml,
  [BuiltinMcpServerNames.didiMcp]: Car,
  [BuiltinMcpServerNames.nowledgeMem]: Database
}

const builtinMcpBrandAssets: Partial<Record<BuiltinMcpServerName, string>> = {
  [BuiltinMcpServerNames.qveris]: qverisLogo,
  [BuiltinMcpServerNames.braveSearch]: braveLogo,
  [BuiltinMcpServerNames.didiMcp]: didiLogo
}

const builtinMcpBrandFaviconHosts: Partial<Record<BuiltinMcpServerName, string>> = {
  [BuiltinMcpServerNames.flomo]: 'flomoapp.com',
  [BuiltinMcpServerNames.nowledgeMem]: 'mem.nowledge.co'
}

/** Icon tile for a built-in MCP server, shared by Discover cards and My Extensions rows. */
export function BuiltinMcpIcon({ name, large = false }: { name: string; large?: boolean }) {
  const known = isBuiltinMcpServerName(name)
  const Icon = (known && builtinMcpIcons[name]) || Wrench
  const brandAsset = known ? builtinMcpBrandAssets[name] : undefined
  const brandHost = known ? builtinMcpBrandFaviconHosts[name] : undefined
  const glyph =
    name === BuiltinMcpServerNames.difyKnowledge ? (
      <Dify className="size-full" aria-hidden />
    ) : brandAsset ? (
      <img src={brandAsset} alt="" className="size-full object-cover" aria-hidden />
    ) : brandHost ? (
      <FallbackFavicon
        hostname={brandHost}
        alt=""
        fullBleed
        fallback={<Icon className={large ? 'size-10' : 'size-7'} strokeWidth={1.75} />}
      />
    ) : (
      <Icon className={large ? 'size-10' : 'size-7'} strokeWidth={1.75} />
    )

  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center overflow-hidden rounded-xl bg-muted text-foreground ${large ? 'size-14' : 'size-10'}`}>
      {glyph}
    </span>
  )
}
