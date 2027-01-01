import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

import type { AttachedSkillDescriptor } from './commands'

export type { AttachedSkillDescriptor }

export interface SkillMountOverlayLink {
  readonly source: string
  readonly target: string
  readonly kind: 'dir' | 'file'
}

export interface SkillMountLaunchOverlay {
  readonly rootDir: string
  dispose(): Promise<void>
}

/** Preset-blind host primitives supplied by Main to harness-owned `CliSkillMountAdapter` implementations. */
export interface SkillMountHost {
  stageSessionSkillsDir(
    skills: readonly AttachedSkillDescriptor[],
    subPath?: string
  ): Promise<{ readonly rootPath: string; readonly skillsPath: string }>
  writeSessionFile(relativePath: string, content: string): Promise<string>
  createHomeOverlay?(realHome: string, links: readonly SkillMountOverlayLink[]): Promise<SkillMountLaunchOverlay>
}

export interface CliSkillMountContext {
  readonly skills: readonly AttachedSkillDescriptor[]
  readonly baseEnv: Readonly<Record<string, string | undefined>>
  readonly cwd: string
  readonly homeDir: string
  readonly platform: NodeJS.Platform
  readonly headless: boolean
  readonly digest: string
}

export type CliSkillMountResult =
  | { readonly kind: 'mcp-gateway'; readonly reason?: string }
  | { readonly kind: 'claude-plugin'; readonly pluginPath: string }
  | { readonly kind: 'env-overrides'; readonly env: Record<string, string>; readonly mountedDir: string }
  | {
      readonly kind: 'overlay'
      readonly envVar: string
      readonly overlay: SkillMountLaunchOverlay
      readonly mountedDir: string
    }

/** Node-side skill mount strategy owned by each `packages/agent-runtime-*` package. */
export interface CliSkillMountAdapter {
  prepareSkillMount(ctx: CliSkillMountContext, host: SkillMountHost): Promise<CliSkillMountResult>
}

export function computeMountedSkillsDigest(skills: readonly AttachedSkillDescriptor[]): string {
  const canonical = skills
    .map((skill) => `${skill.folderName}\0${resolve(skill.directory)}`)
    .sort()
    .join('\n')
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}
