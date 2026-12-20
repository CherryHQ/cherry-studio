import { macosMajorVersion } from '@main/core/platform'
import type { McpServer } from '@shared/data/types/mcpServer'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

/** The host facts a builtin MCP server's platform requirement is checked against. */
interface McpHost {
  readonly platform: string
  /** Undefined off macOS. */
  readonly macosMajorVersion?: number
}

type SupportCheckedServer = Pick<McpServer, 'installSource' | 'name'>

/**
 * Whether the server can run on the given host. Only the builtin Apple Calendar server has a
 * requirement: its helper uses the EventKit access API that macOS 14 introduced.
 */
export const isMcpServerSupportedOn = (server: SupportCheckedServer, host: McpHost): boolean =>
  server.installSource !== 'builtin' ||
  server.name !== BuiltinMcpServerNames.appleCalendar ||
  (host.platform === 'darwin' && (host.macosMajorVersion ?? 0) >= 14)

/**
 * Whether the server can run on this machine. Unsupported builtin servers are treated as
 * disabled: they are never installed, resolved or connected, the UI and agent catalogs hide
 * them, and the assistant's MCP diagnostic marks them as unsupported.
 */
export const isMcpServerSupportedHere = (server: SupportCheckedServer): boolean =>
  // Read per call: tests that mock part of @main/core/platform must not fail on import.
  isMcpServerSupportedOn(server, { platform: process.platform, macosMajorVersion })
