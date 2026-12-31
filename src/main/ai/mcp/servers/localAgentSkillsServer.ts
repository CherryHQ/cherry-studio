import { isUtf8 } from 'node:buffer'
import fs from 'node:fs/promises'
import path from 'node:path'

import { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { findSkillMdPath } from '@main/utils/markdownParser'

const MAX_LISTED_FILES = 100
const MAX_LIST_DEPTH = 4
const MAX_FILE_BYTES = 256 * 1024

export interface AttachedLocalSkillDescriptor {
  readonly id: string
  readonly name: string
  readonly folderName: string
  readonly description: string
  readonly directory: string
}

function findSkill(
  skills: readonly AttachedLocalSkillDescriptor[],
  requestedName: string
): AttachedLocalSkillDescriptor | undefined {
  const needle = requestedName.trim()
  // Slash commands and composer chips address skills by their unique folder name.
  const byFolder = skills.find((skill) => skill.folderName === needle)
  if (byFolder) return byFolder

  const byName = skills.filter((skill) => skill.name === needle)
  if (byName.length > 1) {
    throw new Error(`Multiple attached skills are named "${needle}". Use the exact folderName from list_skills.`)
  }
  return byName[0]
}

async function listSkillFiles(rootDir: string): Promise<string[]> {
  const files: string[] = []

  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_LIST_DEPTH || files.length >= MAX_LISTED_FILES) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= MAX_LISTED_FILES) break
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), rel, depth + 1)
      } else if (entry.isFile()) {
        files.push(rel)
      }
    }
  }

  await walk(rootDir, '', 0)
  return files
}

async function resolveContainedFilePath(skillDir: string, relativePath: string): Promise<string | null> {
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.includes('\0')) return null
  const realRoot = await fs.realpath(skillDir)
  const candidate = path.resolve(realRoot, relativePath)
  const relFromRoot = path.relative(realRoot, candidate)
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot) || relFromRoot === '') return null
  let realTarget: string
  try {
    realTarget = await fs.realpath(candidate)
  } catch {
    return null
  }
  const realRel = path.relative(realRoot, realTarget)
  if (realRel.startsWith('..') || path.isAbsolute(realRel) || realRel === '') return null
  return realTarget
}

async function readBoundedUtf8(filePath: string): Promise<string> {
  const stat = await fs.stat(filePath)
  if (!stat.isFile()) throw new Error('Target is not a regular file')
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`File exceeds maximum size of ${MAX_FILE_BYTES} bytes`)
  }
  const buffer = await fs.readFile(filePath)
  if (!isUtf8(buffer)) {
    throw new Error('Target is not a valid UTF-8 text file')
  }
  return buffer.toString('utf8')
}

/** Creates a read-only MCP server exposing the Agent's Cherry-attached Skills. */
export function createLocalAgentSkillsServer(skills: readonly AttachedLocalSkillDescriptor[]): McpServer {
  const server = new McpServer({ name: 'cherry-skills', version: '0.1.0' })
  const skillName = z
    .string()
    .min(1)
    .describe('Use folderName from list_skills. A unique skill name also works if no folder matches.')

  server.registerTool(
    'list_skills',
    {
      title: 'List attached skills',
      description: 'List the Cherry Studio skills attached to this Agent profile.',
      inputSchema: z.object({})
    },
    async () => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            skills.map(({ name, folderName, description }) => ({ name, folderName, description })),
            null,
            2
          )
        }
      ]
    })
  )

  server.registerTool(
    'read_skill',
    {
      title: 'Read attached skill',
      description: 'Read SKILL.md and list supporting files for an attached Cherry Studio skill.',
      inputSchema: z.object({
        name: skillName
      })
    },
    async ({ name }) => {
      const skill = findSkill(skills, name)
      if (!skill) {
        return { isError: true, content: [{ type: 'text', text: `Unknown attached skill: ${name}` }] }
      }
      const skillMdPath = await findSkillMdPath(skill.directory)
      if (!skillMdPath) {
        return { isError: true, content: [{ type: 'text', text: `SKILL.md not found for skill: ${skill.name}` }] }
      }
      const resolvedSkillMd = await resolveContainedFilePath(
        skill.directory,
        path.relative(skill.directory, skillMdPath)
      )
      if (!resolvedSkillMd) {
        return {
          isError: true,
          content: [{ type: 'text', text: `SKILL.md escapes skill directory for skill: ${skill.name}` }]
        }
      }
      try {
        const [content, files] = await Promise.all([readBoundedUtf8(resolvedSkillMd), listSkillFiles(skill.directory)])
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ name: skill.name, folderName: skill.folderName, files, content }, null, 2)
            }
          ]
        }
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }]
        }
      }
    }
  )

  server.registerTool(
    'read_skill_file',
    {
      title: 'Read skill file',
      description: 'Read a supporting UTF-8 text file inside an attached Cherry Studio skill directory.',
      inputSchema: z.object({
        name: skillName,
        path: z.string().min(1).describe('Relative path within the skill directory.')
      })
    },
    async ({ name, path: relativePath }) => {
      const skill = findSkill(skills, name)
      if (!skill) {
        return { isError: true, content: [{ type: 'text', text: `Unknown attached skill: ${name}` }] }
      }
      const resolved = await resolveContainedFilePath(skill.directory, relativePath)
      if (!resolved) {
        return {
          isError: true,
          content: [{ type: 'text', text: `File not found or outside skill directory: ${relativePath}` }]
        }
      }
      try {
        const content = await readBoundedUtf8(resolved)
        return { content: [{ type: 'text', text: content }] }
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }]
        }
      }
    }
  )

  return server
}
