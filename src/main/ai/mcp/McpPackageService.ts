import * as fs from 'node:fs'
import * as path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import { applyPlatformOverrides, type McpPackageManifest, type ResolvedMcpConfig } from '@main/utils/mcpPackageManifest'

const logger = loggerService.withContext('McpPackageService')

/**
 * Ensure a target path is within the base directory to prevent path traversal attacks.
 *
 * @param basePath - The base directory that the target must be within
 * @param targetPath - The target path to validate
 * @returns The resolved target path if valid
 * @throws Error if the target path escapes the base directory
 */
export function ensurePathWithin(basePath: string, targetPath: string): string {
  const resolvedBase = path.resolve(basePath)
  const resolvedTarget = path.resolve(path.normalize(targetPath))

  // Must be direct child of base directory, no subdirectories allowed
  if (path.dirname(resolvedTarget) !== resolvedBase) {
    throw new Error('Path traversal detected: target path must be direct child of base directory')
  }

  return resolvedTarget
}

export class McpPackageService {
  private get tempDir(): string {
    return application.getPath('feature.dxt.uploads.temp')
  }
  private get mcpDir(): string {
    return application.getPath('feature.mcp')
  }

  private isWithinDir(baseDir: string, targetPath: string): boolean {
    const relative = path.relative(baseDir, targetPath)
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  }

  /**
   * Get resolved MCP configuration for a legacy package server with platform overrides and variable substitution
   */
  public getResolvedMcpConfig(dxtPath: string, userConfig?: Record<string, unknown>): ResolvedMcpConfig | null {
    try {
      const resolvedMcpDir = path.resolve(this.mcpDir)
      const resolvedDxtPath = path.resolve(dxtPath)
      const realMcpDir = fs.existsSync(resolvedMcpDir) ? fs.realpathSync(resolvedMcpDir) : null
      const lexicallyWithin =
        this.isWithinDir(resolvedMcpDir, resolvedDxtPath) ||
        (realMcpDir !== null && this.isWithinDir(realMcpDir, resolvedDxtPath))
      if (!lexicallyWithin) {
        logger.warn(`Blocked package resolution outside MCP directory: ${dxtPath}`)
        return null
      }

      const manifestPath = path.join(resolvedDxtPath, 'manifest.json')
      if (!fs.existsSync(manifestPath)) {
        logger.error(`Manifest not found: ${manifestPath}`)
        return null
      }

      const realDxtPath = fs.realpathSync(resolvedDxtPath)
      const realManifestPath = fs.realpathSync(manifestPath)
      if (
        !realMcpDir ||
        !this.isWithinDir(realMcpDir, realDxtPath) ||
        !this.isWithinDir(realDxtPath, realManifestPath)
      ) {
        logger.warn(`Blocked symlinked package resolution outside MCP directory: ${dxtPath}`)
        return null
      }

      const manifestContent = fs.readFileSync(realManifestPath, 'utf-8')
      const manifest: McpPackageManifest = JSON.parse(manifestContent)

      if (!manifest.server?.mcp_config) {
        logger.error('No mcp_config found in manifest')
        return null
      }

      const resolvedConfig = applyPlatformOverrides(manifest.server.mcp_config, realDxtPath, userConfig)

      logger.debug('Resolved MCP config:', {
        command: resolvedConfig.command,
        args: resolvedConfig.args,
        env: resolvedConfig.env ? Object.keys(resolvedConfig.env) : undefined
      })

      return resolvedConfig
    } catch (error) {
      logger.error('Failed to resolve MCP config:', error as Error)
      return null
    }
  }

  private resolveContainedMcpDir(targetPath: string): string | null {
    try {
      return ensurePathWithin(this.mcpDir, targetPath)
    } catch (error) {
      if (fs.existsSync(this.mcpDir) && fs.existsSync(targetPath)) {
        try {
          return ensurePathWithin(fs.realpathSync(this.mcpDir), fs.realpathSync(targetPath))
        } catch (realError) {
          logger.warn('Refusing to remove dxtPath outside MCP directory', {
            targetPath,
            error: realError instanceof Error ? realError.message : String(realError)
          })
          return null
        }
      }
      logger.warn('Refusing to remove dxtPath outside MCP directory', {
        targetPath,
        error: error instanceof Error ? error.message : String(error)
      })
      return null
    }
  }

  public normalizePackageDirKey(targetPath: string): string {
    let resolved = path.resolve(targetPath)
    if (fs.existsSync(resolved)) {
      try {
        resolved = fs.realpathSync(resolved)
      } catch {
        // Keep lexical path.resolve when realpath fails on transient entries.
      }
    }
    return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved
  }

  /**
   * Resolve the contained directory within `feature.mcp` that `cleanupPackageServer`
   * would remove, returning `null` if `dxtPath` escapes or no directory exists.
   */
  public resolveCleanupDir(serverName: string, dxtPath?: string): string | null {
    try {
      const trimmedDxtPath = dxtPath?.trim()
      if (trimmedDxtPath) {
        const resolvedDxtDir = this.resolveContainedMcpDir(trimmedDxtPath)
        if (!resolvedDxtDir) {
          return null
        }
        if (fs.existsSync(resolvedDxtDir)) {
          return resolvedDxtDir
        }
      }

      const serverDir = ensurePathWithin(this.mcpDir, path.join(this.mcpDir, `server-${serverName}`))
      return fs.existsSync(serverDir) ? serverDir : null
    } catch {
      return null
    }
  }

  public cleanupPackageServer(serverName: string, dxtPath?: string): boolean {
    try {
      const targetDir = this.resolveCleanupDir(serverName, dxtPath)
      if (targetDir) {
        logger.debug(`Removing package server directory: ${targetDir}`)
        fs.rmSync(targetDir, { recursive: true, force: true })
        return true
      }

      logger.warn(`Server directory not found: ${dxtPath?.trim() || path.join(this.mcpDir, `server-${serverName}`)}`)
      return false
    } catch (error) {
      logger.error('Failed to cleanup package server:', error as Error)
      return false
    }
  }

  public cleanup() {
    try {
      if (fs.existsSync(this.tempDir)) {
        fs.rmSync(this.tempDir, { recursive: true, force: true })
      }
    } catch (error) {
      logger.error('Cleanup error:', error as Error)
    }
  }
}

export const mcpPackageService = new McpPackageService()

export default McpPackageService
