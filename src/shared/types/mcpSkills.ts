import { SkillSchema, SKILLS_EXTENSION_ID, SKILL_LIMITS } from '@modelcontextprotocol/core/ext/skills'
import type * as z from 'zod'

import type * as Protocol from '@cherrystudio/protocol/domain/mcp'

import { McpServerOriginSchema } from './mcp'

export type { McpSkill, McpSkillEntry } from '@cherrystudio/protocol/domain/mcp'

export const MCP_SKILLS_EXTENSION = SKILLS_EXTENSION_ID
export const MCP_SKILL_MAX_FILES = SKILL_LIMITS.files
export const MCP_SKILL_MAX_BYTES = SKILL_LIMITS.bytes
export const McpSkillSchema = SkillSchema

export const McpSkillEntrySchema = McpSkillSchema.extend(
  McpServerOriginSchema.shape
) satisfies z.ZodType<Protocol.McpSkillEntry>
