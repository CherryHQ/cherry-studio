import path from 'node:path'

import { application } from '@application'
import { isPromisedNoContents } from '@data/services/newUserGuideProgress'
import { loggerService } from '@logger'
import { listConvertedAttachments } from '@main/ai/mcp/servers/convertedDocuments'
import { listAttachedFilePaths } from '@main/ai/messages/agentSessionAttachments'
import { readFileTasksLists } from '@main/ai/newUserGuide/fileTasksOutcome'
import { t } from '@main/i18n'
import { READ_FILE_TOOL_NAME, REPORT_ARTIFACTS_TOOL_NAME, TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import { PI_TOOL_EXEC_TOOL_NAME, PI_TOOL_RECALL_TOOL_NAME, PI_TOOL_SEARCH_TOOL_NAME } from '@shared/ai/piBuiltinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import { displayFileName } from './commandPolicy'
import { isPathWithinAllowedRoots } from './pathContainment'
import { normalizePiNativePathInput } from './userDataSqliteGuard'

const logger = loggerService.withContext('ContentRule')

/** Tools whose result never holds file contents. The calls that a subagent or a script makes are checked one by one. */
const SILENT_TOOLS = new Set([
  'AskUserQuestion',
  'todo_write',
  'get_goal',
  'create_goal',
  'update_goal',
  'subagent',
  'message_subagent',
  'stop_subagent',
  'write',
  PI_TOOL_EXEC_TOOL_NAME,
  PI_TOOL_SEARCH_TOOL_NAME,
  PI_TOOL_RECALL_TOOL_NAME
])

/** Tools of Cherry's `files` server that show the result card or can only read what the user attached. */
const SILENT_FILE_TOOLS = new Set([REPORT_ARTIFACTS_TOOL_NAME, READ_FILE_TOOL_NAME])

export interface ContentRuleSession {
  sessionId: string
  workspacePath: string
  agentDataPath: string
  /** The directory of the `cherry-file-tasks` skill. */
  skillPath: string
}

export interface ContentRuleCall {
  tool: string
  input: Readonly<Record<string, unknown>>
  /** Set for an MCP tool. An external server has no `cherryServer`, whatever it calls itself. */
  mcp?: { cherryServer?: string; name: string }
  /** One direct call of the unchanged script of the skill. */
  isFileTasksCall: boolean
}

/** Read for every call, so it also holds after a restart. A record that cannot be read counts as on. */
export function isContentRuleOn(sessionId: string): boolean {
  try {
    return isPromisedNoContents(application.get('DbService').getDb(), sessionId)
  } catch (error) {
    logger.warn('The new-user guide progress could not be read', error as Error)
    return true
  }
}

/** What to ask before a call that may give file contents to the model. Undefined when it cannot, or the rule is off. */
export async function findContentQuestion(
  session: ContentRuleSession,
  call: ContentRuleCall
): Promise<string | undefined> {
  if (!isContentRuleOn(session.sessionId) || call.isFileTasksCall) return undefined
  const { input, mcp, tool } = call
  const fileTool = mcp?.cherryServer === CHERRY_MCP_SERVER.FILES ? mcp.name : undefined
  if (mcp ? fileTool && SILENT_FILE_TOOLS.has(fileTool) : SILENT_TOOLS.has(tool)) return undefined
  const isRead = !mcp && tool === 'read'
  if ((!isRead && fileTool !== TO_MARKDOWN_TOOL_NAME) || typeof input.path !== 'string' || !input.path)
    return t('command_approval.file_contents.any')
  const file = isRead ? normalizePiNativePathInput(input.path) : input.path
  if (await (isRead ? isPartOfTask(session, file) : isAttachedByUser(session, file))) return undefined
  return t('command_approval.file_contents.read', { name: displayFileName(path.basename(file)) })
}

/** Holds for a file, not for a folder or the files in it. */
export const isAttachedByUser = (session: Pick<ContentRuleSession, 'sessionId' | 'workspacePath'>, file: string) =>
  isOneOf(session.workspacePath, file, () => listAttachedFilePaths(session.sessionId))

/** Also holds for the files of the skill, the plans, records and lists of the task, and converted attachments. */
const isPartOfTask = ({ agentDataPath, sessionId, skillPath, workspacePath }: ContentRuleSession, file: string) =>
  isOneOf(
    workspacePath,
    file,
    () => [
      ...listAttachedFilePaths(sessionId),
      ...listConvertedAttachments(agentDataPath, sessionId),
      ...readFileTasksLists(sessionId)
    ],
    [skillPath, path.join(agentDataPath, 'file-tasks')]
  )

/** A file that cannot be looked up is none of them. */
async function isOneOf(basePath: string, file: string, listFiles: () => string[], folders: string[] = []) {
  try {
    return await isPathWithinAllowedRoots({
      targetPath: file,
      basePath,
      requiredRoots: [],
      optionalRoots: folders,
      allowedFiles: listFiles(),
      allowMissingTarget: false
    })
  } catch (error) {
    logger.warn('A file could not be matched with the ones the user attached', error as Error)
    return false
  }
}
