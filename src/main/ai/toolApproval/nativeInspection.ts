import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import {
  type CommandCheck,
  type CommandDialect,
  checkCommand,
  type FileTasksContext,
  isReadOnlyCommand
} from './commandPolicy'
import { detectGlobalInstall, detectMiseMutation } from './dependencyGuard'
import { evaluateUserDataSqliteGuard, type UserDataSqliteGuardDecision } from './userDataSqliteGuard'

export interface ShellInspectionInput {
  readonly command: string
  readonly dialect: CommandDialect
  readonly runtime: 'claude-code' | 'pi-durable'
  readonly toolName: string
  readonly args: unknown
  readonly cwd: string
  readonly workspacePath: string
  readonly agentDataPath: string
  readonly builtinRole?: string
  readonly fileTasks?: FileTasksContext
  readonly permissionMode?: AgentPermissionMode
  readonly checkReadOnly?: boolean
  readonly signal?: AbortSignal
  /** Skip SQLite check when the caller evaluates it in a separate guard table. */
  readonly skipSqlite?: boolean
}

export interface ShellInspectionResult {
  readonly commandPolicy: CommandCheck
  readonly globalInstall: string | undefined
  readonly miseMutation: string | undefined
  readonly sqlite: UserDataSqliteGuardDecision | undefined
  readonly readOnly: boolean
}

export async function inspectShellCommand(input: ShellInspectionInput): Promise<ShellInspectionResult> {
  const [commandPolicy, globalInstall, miseMutation, sqlite, readOnly] = await Promise.all([
    checkCommand({
      command: input.command,
      dialect: input.dialect,
      cwd: input.cwd,
      workspacePath: input.workspacePath,
      agentDataPath: input.agentDataPath,
      builtinRole: input.builtinRole,
      fileTasks: input.fileTasks,
      permissionMode: input.permissionMode
    }),
    detectGlobalInstall(input.command, input.dialect),
    detectMiseMutation(input.command, input.dialect),
    input.skipSqlite
      ? undefined
      : evaluateUserDataSqliteGuard({
          runtime: input.runtime,
          toolName: input.toolName,
          args: input.args,
          cwd: input.cwd,
          workspacePath: input.workspacePath,
          signal: input.signal
        }),
    input.checkReadOnly ? isReadOnlyCommand(input.command, input.dialect) : false
  ])

  return {
    commandPolicy,
    globalInstall: globalInstall ?? undefined,
    miseMutation: miseMutation ?? undefined,
    sqlite,
    readOnly
  }
}
