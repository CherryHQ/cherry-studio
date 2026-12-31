import * as child from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import * as path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import * as mcp from '@modelcontextprotocol/server'
import * as events from '@modelcontextprotocol/server/ext/events'
import * as skills from '@modelcontextprotocol/server/ext/skills'
import * as tasks from '@modelcontextprotocol/server/ext/tasks'

import type { readOfficialArchive } from '@cherrystudio/agent-plugin-format/archive'
import { parsePluginEntry } from '@cherrystudio/agent-plugin-format/server'
import * as sdk from '@cherrystudio/plugin-sdk'
import * as api from '@cherrystudio/plugin-sdk/api'
import type { HostModules } from '@cherrystudio/plugin-sdk/build'
import * as genUi from '@cherrystudio/plugin-sdk/gen-ui'
import * as server from '@cherrystudio/plugin-sdk/server'
import * as agent from '@cherrystudio/plugin-sdk/server/agent'

import { compilePluginFactory, type LinkedPluginModule } from '../../../../../shared/utils/officialPluginModule'

/** The linker and server loader must expose exactly the same host modules and exports. */
export const serverHostModules = {
  '@cherrystudio/plugin-sdk': sdk,
  '@cherrystudio/plugin-sdk/gen-ui': genUi,
  '@cherrystudio/plugin-sdk/gen-ui/jsx-runtime': genUi,
  '@cherrystudio/plugin-sdk/gen-ui/jsx-dev-runtime': genUi,
  '@cherrystudio/plugin-sdk/api': api,
  '@cherrystudio/plugin-sdk/server': server,
  '@cherrystudio/plugin-sdk/server/agent': agent,
  '@modelcontextprotocol/server': mcp,
  '@modelcontextprotocol/server/ext/events': events,
  '@modelcontextprotocol/server/ext/skills': skills,
  '@modelcontextprotocol/server/ext/tasks': tasks,
  'node:child_process': child,
  'node:crypto': { createHash, randomBytes, randomUUID },
  'node:fs': { existsSync, realpathSync },
  'node:fs/promises': fs,
  'node:string_decoder': { StringDecoder },
  'node:os': { homedir, tmpdir },
  'node:path': path,
  'node:url': { fileURLToPath },
  'node:util': { promisify }
} satisfies HostModules<'server'>

const exportsByModule = new Map<string, Set<string>>(
  Object.entries(serverHostModules).map(([id, mod]) => [id, new Set(Object.getOwnPropertyNames(mod))] as const)
)

export function linkPluginEntry(source: string): LinkedPluginModule {
  const entry = parsePluginEntry(source, exportsByModule)
  compilePluginFactory(entry)
  return entry
}

export function linkOfficialServer({ manifest, files }: ReturnType<typeof readOfficialArchive>) {
  const path = manifest.extension.native.server.slice(2)
  return linkPluginEntry(new TextDecoder('utf-8', { fatal: true }).decode(files[path]))
}
