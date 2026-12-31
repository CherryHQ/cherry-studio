import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

export const convertedDocumentsDirectory = (agentDataPath: string) => path.join(agentDataPath, 'tmp', 'to-markdown')

/** Starts the name of text that was converted from a file the user attached in this session. */
export const convertedAttachmentPrefix = (sessionId: string) => `attached-${sessionId}-`

export function listConvertedAttachments(agentDataPath: string, sessionId: string): string[] {
  const directory = convertedDocumentsDirectory(agentDataPath)
  if (!existsSync(directory)) return []
  const prefix = convertedAttachmentPrefix(sessionId)
  return readdirSync(directory)
    .filter((name) => name.startsWith(prefix))
    .map((name) => path.join(directory, name))
}
