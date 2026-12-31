import { existsSync } from 'node:fs'
import path from 'node:path'

import { application } from '@application'
import {
  isPromisedNoContents,
  readNewUserGuideProgress,
  recordFileTasksRequestTx
} from '@data/services/newUserGuideProgress'
import { loggerService } from '@logger'
import { listConvertedAttachments } from '@main/ai/mcp/servers/convertedDocuments'
import { listAgentSessionAttachments, listAttachedFilePaths } from '@main/ai/messages/agentSessionAttachments'
import { readFileTasksFiles } from '@main/ai/newUserGuide/fileTasksOutcome'
import { t } from '@main/i18n'
import { isSameOrInside } from '@main/utils/file'
import { READ_FILE_TOOL_NAME, REPORT_ARTIFACTS_TOOL_NAME, TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import { PI_TOOL_EXEC_TOOL_NAME, PI_TOOL_RECALL_TOOL_NAME, PI_TOOL_SEARCH_TOOL_NAME } from '@shared/ai/piBuiltinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import { displayFileName } from './commandPolicy'
import { isPathWithinAllowedRoots } from './pathContainment'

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
  PI_TOOL_EXEC_TOOL_NAME,
  PI_TOOL_SEARCH_TOOL_NAME,
  PI_TOOL_RECALL_TOOL_NAME
])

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
  if (!isContentRuleOn(session.sessionId)) return undefined
  const { input, mcp, tool } = call
  if (call.isFileTasksCall) return undefined
  const fileTool = mcp?.cherryServer === CHERRY_MCP_SERVER.FILES ? mcp.name : undefined
  if ((!mcp && SILENT_TOOLS.has(tool)) || fileTool === REPORT_ARTIFACTS_TOOL_NAME) return undefined
  if (fileTool === READ_FILE_TOOL_NAME && isOwnHandle(session.sessionId, input.filename)) return undefined

  const isExempt =
    fileTool === TO_MARKDOWN_TOOL_NAME
      ? isAttachedByUser
      : { read: isPartOfTask, write: isRequestOfTask }[mcp ? '' : tool]
  if (!isExempt || typeof input.path !== 'string' || !input.path) return t('command_approval.file_contents.any')
  // The tools open a path as it is written before they try other spellings, so only that file can be exempt.
  if (await isExempt(session, input.path)) return undefined
  return tool === 'write'
    ? t('command_approval.file_contents.any')
    : t('command_approval.file_contents.read', { name: displayFileName(path.basename(input.path)) })
}

function isOwnHandle(sessionId: string, handle: unknown): boolean {
  try {
    return listAgentSessionAttachments(sessionId, { onlyWrittenByUser: true }).some((file) => file.handle === handle)
  } catch (error) {
    logger.warn('The files that the user attached could not be read', error as Error)
    return false
  }
}

const storeOf = (agentDataPath: string, ...names: string[]) => path.join(agentDataPath, 'file-tasks', ...names)

/**
 * The plans and rows that the script asks for. A file anywhere else could change what a later call without a card
 * runs, and one that another conversation wrote can hold contents, such as the rows of invoices.
 */
async function isRequestOfTask({ agentDataPath, sessionId, workspacePath }: ContentRuleSession, file: string) {
  const requests = storeOf(agentDataPath, 'requests')
  if (!(await isOneOf(workspacePath, file, () => [], [requests], true))) return false
  const name = path.relative(requests, path.resolve(workspacePath, file))
  if (readGuide(sessionId)?.fileTasksRequests?.includes(name)) return true
  if (existsSync(path.join(requests, name))) return false
  application.get('DbService').withWriteTx((tx) => recordFileTasksRequestTx(tx, sessionId, name))
  return true
}

function readGuide(sessionId: string) {
  const guide = readNewUserGuideProgress(application.get('DbService').getDb())
  return guide?.sessionId === sessionId ? guide : undefined
}

/** Files in the working directory are attached by their place, which can hold another file once the script moved some. */
function listAttachedFiles({ sessionId, workspacePath }: Pick<ContentRuleSession, 'sessionId' | 'workspacePath'>) {
  const files = listAttachedFilePaths(sessionId)
  if (!isContentRuleOn(sessionId)) return files
  const guide = readGuide(sessionId)
  return guide && !guide.mayHaveMovedFiles ? files : files.filter((file) => !isSameOrInside(file, workspacePath))
}

/** Holds for a file, not for a folder or the files in it. */
export const isAttachedByUser = (session: Pick<ContentRuleSession, 'sessionId' | 'workspacePath'>, file: string) =>
  isOneOf(session.workspacePath, file, () => listAttachedFiles(session))

/** Also holds for the files of the skill, the requests, plans, records and lists of the task, and converted attachments. */
const isPartOfTask = (session: ContentRuleSession, file: string) =>
  isOneOf(
    session.workspacePath,
    file,
    () => {
      const guide = readGuide(session.sessionId)
      return [
        ...listAttachedFiles(session),
        ...listConvertedAttachments(session.agentDataPath, session.sessionId),
        ...(guide?.fileTasksRequests ?? []).map((name) => storeOf(session.agentDataPath, 'requests', name)),
        ...(guide ? readFileTasksFiles(guide, storeOf(session.agentDataPath)) : [])
      ]
    },
    [session.skillPath]
  )

/** A file that cannot be looked up is none of them. */
async function isOneOf(
  basePath: string,
  file: string,
  listFiles: () => string[],
  folders: string[] = [],
  allowMissingTarget = false
) {
  try {
    return await isPathWithinAllowedRoots({
      targetPath: file,
      basePath,
      requiredRoots: [],
      optionalRoots: folders,
      allowedFiles: listFiles(),
      allowMissingTarget
    })
  } catch (error) {
    logger.warn('A file could not be matched with the ones the user attached', error as Error)
    return false
  }
}
