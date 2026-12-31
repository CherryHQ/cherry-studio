import fs from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript'
import importX from 'eslint-plugin-import-x'
import { parseSync, visitorKeys } from 'oxc-parser'

import { structuredCloneGlobal, structuredCloneProperties } from './copy.mjs'

// --- renderer dependency-direction boundary gate (import-x/no-restricted-paths) ---
const ROOT_DIR = fileURLToPath(new URL('../..', import.meta.url))
const PAGE_DOMAINS = fs
  .readdirSync(path.join(ROOT_DIR, 'src/renderer/pages'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)

// A page must not import a sibling page domain; its own subtree is allowed via `except` (resolved relative to `from`).
const pageSiblingZones = PAGE_DOMAINS.map((p) => ({
  target: `src/renderer/pages/${p}`,
  from: 'src/renderer/pages',
  except: [`./${p}`],
  message: 'A page must not import another page (cross-page coupling). architecture/renderer.md §7.'
}))

// Topic barrels under services/: a services/<topic>/ exposes exactly one curated index.ts as its sole
// external entry (architecture/renderer.md §3.1/§5). Auto-discovered from the filesystem so a new topic dir
// needs zero rule edits — mirrors pageSiblingZones above. A topic's own subtree is excluded from `target`
// (extglob negation), so internal `./sibling` imports stay legal while every outside importer is limited to
// the barrel. Applied in every renderer importer region via blocks L/P/B below.
const SERVICES_DIR = path.join(ROOT_DIR, 'src/renderer/services')
const serviceTopics = fs
  .readdirSync(SERVICES_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name !== '__tests__' && d.name !== '__mocks__')
  .filter((d) => fs.existsSync(path.join(SERVICES_DIR, d.name, 'index.ts')))
  .map((d) => d.name)

const serviceBarrelZones = serviceTopics.map((topic) => ({
  target: [
    `src/renderer/!(services)/**/*`, // importers outside services/ entirely
    `src/renderer/services/!(${topic})/**/*`, // sibling topic dirs
    `src/renderer/services/*` // flat files at the services/ root
  ],
  from: [`src/renderer/services/${topic}/!(index).{ts,tsx,js,jsx}`, `src/renderer/services/${topic}/!(index)/**/*`],
  message: `services/${topic}/ is a topic barrel — import @renderer/services/${topic} (its index.ts), not its internals. architecture/renderer.md §3.1/§5.`
}))

// Each block's `files` is scoped so the three no-restricted-paths instances (L/P/B) never both apply to one
// file — flat config merges rules by key (last-wins), which would otherwise drop one block silently.
const SHARED_BUCKET_FILES = [
  'src/renderer/components/**/*.{ts,tsx,js,jsx}',
  'src/renderer/hooks/**/*.{ts,tsx,js,jsx}',
  'src/renderer/services/**/*.{ts,tsx,js,jsx}',
  'src/renderer/utils/**/*.{ts,tsx,js,jsx}'
]
const PAGE_FILES = ['src/renderer/pages/**/*.{ts,tsx,js,jsx}']
const RENDERER_IGNORES = ['src/renderer/**/*.test.*', 'src/renderer/**/__tests__/**', 'src/renderer/**/__mocks__/**']
const boundarySettings = {
  'import-x/resolver-next': [
    createTypeScriptImportResolver({ project: path.join(ROOT_DIR, 'tsconfig.web.json'), alwaysTryTypes: true })
  ]
}
const cycleSettings = { ...boundarySettings, 'import-x/extensions': ['.js', '.jsx', '.ts', '.tsx'] }

// import-x parses each dependency into ESLint SourceCode and prints cycle routes by line,
// so the oxc AST needs ESLint ranges, locations, and token arrays.
const dependencyParser = {
  meta: { name: 'import-boundaries/oxc-dependency-parser' },
  parseForESLint(code, { filePath }) {
    const { program, comments, errors } = parseSync(filePath, code, { range: true })
    if (errors.length > 0) throw new SyntaxError(errors[0].message)
    const lineStarts = [0]
    for (const match of code.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) lineStarts.push(match.index + match[0].length)
    const position = (offset) => {
      let low = 0
      let high = lineStarts.length - 1
      while (low < high) {
        const middle = (low + high + 1) >> 1
        if (lineStarts[middle] <= offset) low = middle
        else high = middle - 1
      }
      return { line: low + 1, column: offset - lineStarts[low] }
    }
    const locate = (node) => {
      node.range = [node.start, node.end]
      node.loc = { start: position(node.start), end: position(node.end) }
    }
    const visit = (node) => {
      locate(node)
      for (const key of visitorKeys[node.type] ?? []) {
        const child = node[key]
        for (const item of Array.isArray(child) ? child : [child]) if (item?.type) visit(item)
      }
    }
    visit(program)
    comments.forEach(locate)
    return { ast: { ...program, comments, tokens: [] }, visitorKeys }
  }
}
// Two independent gates: block1 (layer edges) is enforced as error — Stage 1 cleared it; block2 (sibling pages) stays warn until features-ization.
const RENDERER_BOUNDARY = 'error'
const PAGE_SIBLING = process.env.RENDERER_PAGE_SIBLING_ERROR ? 'error' : 'warn'

// Put import bans for the same files in one `patterns` array because overrides replace rule options.
// Use a line-level lint directive for an approved exception.
const BAN_RENDERER_FROM_MAIN = {
  group: ['@renderer', '@renderer/**', '**/renderer/**'],
  message:
    'Main/preload must not import renderer code. Use `@shared` for cross-process types, or `src/main` for main-only types. See docs/dev/references/architecture/shared-layer.md.'
}
// Only reaches src/main + src/preload (below). `tests/**` is globally ignored by this
// config, so the out-of-src harness is not covered — it goes through applyMigrations by
// convention, not by enforcement.
const BAN_DRIZZLE_MIGRATOR = {
  group: ['drizzle-orm/*/migrator'],
  message:
    "Do not call drizzle's migrate() directly — its transaction makes drizzle-kit's `PRAGMA foreign_keys=OFF` a no-op, so any table-recreate migration silently cascades child rows away. Use applyMigrations() from @data/db/applyMigrations."
}
// MCP SDK v1 stays installed only as the Claude Agent SDK's type peer; app code uses v2.
const BAN_MCP_SDK_V1 = {
  group: ['@modelcontextprotocol/sdk', '@modelcontextprotocol/sdk/**'],
  message:
    'MCP SDK v1 is only a type peer of the Claude Agent SDK. Use @modelcontextprotocol/client, @modelcontextprotocol/server, or @modelcontextprotocol/core.'
}

const BAN_WEB_SEARCH_INTERNALS = {
  group: ['**/packages/web-search/src/**', '@cherrystudio/web-search/src/**', '@cherrystudio/web-search/dist/**'],
  message: 'Use the public @cherrystudio/web-search entries instead of importing package internals.'
}
// Classic TypeScript 5.9 stays installed only for lint plugin peers and the editor SDK; code uses the 7.1 API.
const BAN_CLASSIC_TYPESCRIPT = {
  regex: '^typescript(?:/|$)',
  message:
    'Use the TypeScript 7.1 API from @typescript/native/* (sync, ast, fs). The root `typescript` package is the classic 5.9 compiler kept only for lint plugin peers and the editor SDK.'
}

const BAN_ACP_SDK = {
  group: ['@agentclientprotocol/sdk', '@agentclientprotocol/sdk/**'],
  message: 'Use @cherrystudio/agent-runtime-acp/v1 for desktop ACP sessions and host callbacks.'
}

const BAN_VERIFIED_STORAGE_UNLINK = {
  regex: '(?:^|/)verifiedStorageUnlink(?:\\.[cm]?[jt]s)?$',
  message: 'Physical storage unlink requires a VerifiedStorageReclaim proof inside orphan sweep or driver autoGC.'
}

const BAN_RENDERER_CHECKPOINT = {
  regex: '(?:^|/)agentSessionContextCheckpoint(?:\\.[cm]?[jt]s)?$',
  message: 'Renderer code must not import internal harness checkpoint schemas.'
}

const BAN_PLUGIN_MAIN_CONTRACTS = {
  group: [
    '@cherrystudio/plugin-sdk/src/**',
    '@cherrystudio/plugin-sdk/dist/**',
    '@cherrystudio/protocol/src/**',
    '@cherrystudio/protocol/dist/**',
    '@cherrystudio/protocol/ui/**'
  ],
  message:
    'Main process must import only public non-UI contracts from @cherrystudio/plugin-sdk or @cherrystudio/protocol/domain/*.'
}

function regexNotWord(word) {
  const alts = [`[^${word[0]}/][^/]*`]
  for (let i = 1; i < word.length; i++) {
    alts.push(`${word.slice(0, i)}(?:[^${word[i]}/][^/]*)?`)
  }
  alts.push(`${word}[^/]+`)
  return `(?:${alts.join('|')})`
}

const NOT_SDK_PLUGIN_REGEX = `^@cherrystudio/plugin-${regexNotWord('sdk')}(?:/|$)`
const NOT_SDK_AND_NOT_CONTRACT_PLUGIN_REGEX = `^@cherrystudio/plugin-${regexNotWord('sdk')}(?:/(?:${regexNotWord('contract')}(?:/.*)?|contract/.*))?$`

const BAN_CONCRETE_PLUGINS_IN_MAIN = [
  {
    regex: NOT_SDK_PLUGIN_REGEX,
    message:
      'Core main code must not import concrete plugins directly. Register built-ins only in src/main/services/plugins/registerBuiltinPlugins.ts.'
  },
  {
    regex: '^(?:(?:\\.\\./){2,})?plugins/',
    message:
      'Core main code must not import from workspace plugins/* directly. Register built-ins only in src/main/services/plugins/registerBuiltinPlugins.ts.'
  }
]

const BAN_PLUGIN_SERVER_IN_RENDERER = {
  group: [
    '@cherrystudio/plugin-sdk/src/**',
    '@cherrystudio/plugin-sdk/dist/**',
    '@cherrystudio/plugin-sdk/server',
    '@cherrystudio/plugin-sdk/server/**'
  ],
  message: 'Use the SDK root or /api in the renderer. React slots and providers live in the renderer.'
}

const BAN_CONCRETE_PLUGINS_IN_RENDERER = [
  {
    regex: NOT_SDK_PLUGIN_REGEX,
    message: 'Core renderer code must not import concrete plugins directly.'
  },
  {
    regex: '^(?:(?:\\.\\./){2,})?plugins/',
    message: 'Core renderer code must not import from workspace plugins/* directly.'
  }
]

const workspaceImportPatterns = [BAN_MCP_SDK_V1, BAN_WEB_SEARCH_INTERNALS, BAN_CLASSIC_TYPESCRIPT]

const PLUGIN_ISOLATION_MESSAGE =
  'Plugins are physically isolated from host internals and sibling implementations. Depend only on @cherrystudio/plugin-sdk public exports or @cherrystudio/plugin-*/contract.'

const PLUGIN_BASE_PATTERNS = [
  ...workspaceImportPatterns,
  {
    group: [
      '@main',
      '@main/**',
      '@renderer',
      '@renderer/**',
      '@data',
      '@data/**',
      '@application',
      '@logger',
      '@shared',
      '@shared/**',
      'electron',
      'better-sqlite3',
      'drizzle-orm',
      'drizzle-orm/**',
      '**/src/main/**',
      '**/src/renderer/**',
      '**/src/shared/**',
      '**/src/preload/**',
      '@cherrystudio/protocol',
      '@cherrystudio/protocol/**',
      '@cherrystudio/plugin-sdk/src/**',
      '@cherrystudio/plugin-sdk/dist/**'
    ],
    message: PLUGIN_ISOLATION_MESSAGE
  },
  {
    group: [
      '@cherrystudio/plugin-sdk/host',
      '@cherrystudio/plugin-sdk/host/**',
      '@cherrystudio/plugin-sdk/ui',
      '@cherrystudio/plugin-sdk/ui/**'
    ],
    message: 'Renderer slots and providers are private. Register surfaces in the Server and use GenUI for slot content.'
  },
  {
    regex: '^(?:(?:\\.\\./){2,})?plugins/',
    message: 'Plugins must not import sibling plugins via relative paths.'
  }
]

const PLUGIN_COMMON_ISOLATION_PATTERNS = [
  ...PLUGIN_BASE_PATTERNS,
  { regex: NOT_SDK_AND_NOT_CONTRACT_PLUGIN_REGEX, message: PLUGIN_ISOLATION_MESSAGE },
  { group: ['@cherrystudio/plugin-sdk/build'], message: 'Build metadata belongs in plugin build configuration.' }
]

const PLUGIN_CONTRACT_SHARED_BAN = {
  group: [
    'node:*',
    'react',
    'react-dom',
    '@cherrystudio/ui',
    '@cherrystudio/ui/**',
    '@cherrystudio/plugin-sdk/server',
    '@cherrystudio/plugin-sdk/server/**',
    'electron'
  ],
  message:
    'Contract and shared plugin modules must stay runtime-neutral (no Node, React, UI, Server SDK, or Electron imports).'
}

const PLUGIN_SERVER_BAN = {
  group: [
    'react',
    'react-dom',
    '@cherrystudio/ui',
    '@cherrystudio/ui/**',
    '@pierre/diffs',
    '@pierre/diffs/**',
    '@cherrystudio/protocol/ui/**'
  ],
  message: 'Server plugin code must not import React, UI, diff renderer, or UI protocol packages.'
}

const PLUGIN_SERVER_CHILD_PROCESS_PATHS = [
  {
    name: 'node:child_process',
    importNames: ['exec', 'execSync'],
    message: 'Use execFile or spawn with explicit argument arrays instead of shell-interpolated exec/execSync.'
  },
  {
    name: 'child_process',
    importNames: ['exec', 'execSync'],
    message: 'Use execFile or spawn with explicit argument arrays instead of shell-interpolated exec/execSync.'
  }
]

const PLUGIN_WORKER_BAN = {
  group: [
    'react-dom',
    'react-dom/**',
    '@cherrystudio/ui',
    '@cherrystudio/ui/**',
    'node:*',
    'child_process',
    'fs',
    'path',
    'electron',
    'zod',
    'zod/**',
    '@cherrystudio/sandbox',
    '@cherrystudio/sandbox/**',
    '@cherrystudio/plugin-sdk/server',
    '@cherrystudio/plugin-sdk/server/**',
    '../server',
    '../server/**',
    '../../server',
    '../../server/**'
  ],
  allowTypeImports: true,
  message: 'Keep desktop UI, Node, server, sandbox and Zod runtime imports out of GenUI Workers.'
}

const baseRendererImportPatterns = [
  ...workspaceImportPatterns,
  {
    group: ['@shared/ipc/schemas', '@shared/ipc/schemas/*'],
    allowTypeImports: true,
    message:
      'Renderer may only `import type` from @shared/ipc/schemas — a value import pulls the entire zod schema set into the renderer bundle.'
  },
  BAN_PLUGIN_SERVER_IN_RENDERER
]
const rendererBase = [...baseRendererImportPatterns, ...BAN_CONCRETE_PLUGINS_IN_RENDERER]
const genUiRenderer = {
  regex:
    '(?:^@cherrystudio/ui/gen-ui|/ui/src/gen-ui|/components/composites/gen-ui(?:/index|/gen-ui-renderer)?)(?:[.][jt]sx?)?$',
  importNames: ['GenUiRenderer'],
  message: 'Render plugin documents through SurfaceGenUi in components/plugins/SurfaceDocument.tsx.'
}
const pluginBridgeIsolation = {
  regex: '^(?:@cherrystudio/plugin-sdk(?:/|$)|.*/plugins(?:/|$)|.*/(?:pluginUi|agentPluginSlots)(?:[.]ts)?$)',
  message: 'Keep the host command kernel and workspace catalog independent of plugin implementations and the SDK.'
}
const commandWriter = {
  regex: '(?:^|/)(?:command(?:/index)?|contributions)(?:[.][jt]s)?$',
  importNames: ['pluginCommandHost'],
  message: 'Only the window plugin registry publishes command entries.'
}
const rendererImports = [...rendererBase, genUiRenderer]
const rendererImportPatterns = [...rendererImports, commandWriter]
const baseMainImportPatterns = [
  ...workspaceImportPatterns,
  BAN_RENDERER_FROM_MAIN,
  BAN_DRIZZLE_MIGRATOR,
  BAN_PLUGIN_MAIN_CONTRACTS
]
const BAN_PI_INTERNALS = {
  regex: '(?:^|/)agent-runtime-pi-durable/(?:src|tests)(?:/|$)',
  message: 'Main consumes Pi behavior through @cherrystudio/agent-runtime-pi-durable.'
}
// Ban direct @ai-sdk/* vendor imports in src/main/ production code.
const BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN = {
  group: ['@ai-sdk/*', '@ai-sdk/*/**', '!@ai-sdk/provider', '!@ai-sdk/provider-utils', '!@ai-sdk/devtools'],
  message:
    'Main process must not import @ai-sdk/* vendor adapters directly. Route through @cherrystudio/model-runtime (or @cherrystudio/model-runtime/providers-cloud).'
}
const mainTestImportPatterns = [...baseMainImportPatterns, ...BAN_CONCRETE_PLUGINS_IN_MAIN]
const mainImportPatterns = [...mainTestImportPatterns, BAN_PI_INTERNALS, BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN]
const utilityImportPatterns = [
  BAN_PI_INTERNALS,
  BAN_WEB_SEARCH_INTERNALS,
  BAN_CLASSIC_TYPESCRIPT,
  BAN_RENDERER_FROM_MAIN,
  BAN_DRIZZLE_MIGRATOR,
  BAN_PLUGIN_MAIN_CONTRACTS,
  ...BAN_CONCRETE_PLUGINS_IN_MAIN
]

// File preview is a portable package: host-app modules are off-limits to its source.
const FILE_PREVIEW_HOST_IMPORTS = [
  '@renderer',
  '@renderer/**',
  '@shared',
  '@shared/**',
  '@data',
  '@data/**',
  '@test-mocks',
  '@test-mocks/**',
  '@logger',
  'electron',
  '**/src/renderer/**',
  '**/src/shared/**',
  '**/src/main/**'
]

// Pi Durable and the fake share the harness contract.
const AGENT_BEHAVIOR_PORTABLE =
  'Agent behavior is harness-neutral: no Pi, Node, Electron, host, logger or AI SDK modules.'
const AGENT_BEHAVIOR_IMPORTS = {
  paths: [
    {
      name: '@cherrystudio/agent-runtime',
      allowTypeImports: true,
      message: 'Agent behavior imports only types from @cherrystudio/agent-runtime.'
    },
    ...['ai', 'electron', '@logger', '@application', ...builtinModules].map((name) => ({
      name,
      message: AGENT_BEHAVIOR_PORTABLE
    }))
  ],
  patterns: [
    ...workspaceImportPatterns,
    {
      group: [
        'node:*',
        'electron/**',
        '@earendil-works/*',
        '@earendil-works/**',
        'ai/**',
        '@ai-sdk/*',
        '@ai-sdk/**',
        '@main/**',
        '@shared/**',
        '@renderer/**',
        '@data/**',
        '@cherrystudio/agent-runtime-pi-durable',
        '@cherrystudio/agent-runtime-pi-durable/**',
        '**/src/main/**',
        '**/src/shared/**',
        '**/src/renderer/**'
      ],
      message: AGENT_BEHAVIOR_PORTABLE
    }
  ]
}
// Flat config replaces a rule wholesale. Each portable layer repeats the dependency restrictions.
const agentBehaviorLayer = (regex, message) => [
  'error',
  { ...AGENT_BEHAVIOR_IMPORTS, patterns: [...AGENT_BEHAVIOR_IMPORTS.patterns, { regex, message }] }
]
const AGENT_RUNTIME_TYPE_NAMES =
  /^(?:RuntimeId|BackendId|ThreadId|InputId|ItemId|DelegationId|NativeInputId|JsonValue|ContentPart)$/
const AGENT_RUNTIME_SELECTORS = [
  {
    selector: `ImportDeclaration[source.value='@cherrystudio/agent-runtime'] > ImportSpecifier[imported.name!=${AGENT_RUNTIME_TYPE_NAMES}]`,
    message:
      'Take only ids, JsonValue and ContentPart from @cherrystudio/agent-runtime; observation items are not history.'
  },
  {
    selector:
      "ImportDeclaration[source.value='@cherrystudio/agent-runtime'] > :matches(ImportNamespaceSpecifier, ImportDefaultSpecifier)",
    message: 'Import named id types from @cherrystudio/agent-runtime.'
  }
]
const KEY_MINT_SELECTORS = [
  {
    selector: "TSAsExpression[typeAnnotation.typeName.name='Key'], TSTypeAssertion[typeAnnotation.typeName.name='Key']",
    message: 'Keys come only from core/keys.ts.'
  }
]
const CORE_SYNC_SELECTORS = [
  { selector: ':function[async=true]', message: 'Core is synchronous so it can run inside a commit.' },
  { selector: 'AwaitExpression', message: 'Core is synchronous so it can run inside a commit.' },
  { selector: 'YieldExpression', message: 'Core is synchronous so it can run inside a commit.' },
  { selector: 'Identifier[name=/^Promise/]', message: 'Core is synchronous so it can run inside a commit.' }
]
const CORE_ENVIRONMENT = 'Core does not touch the environment; take time and ids as facts.'
const AGENT_BEHAVIOR_TIMERS = [
  'setTimeout',
  'setInterval',
  'setImmediate',
  'clearTimeout',
  'clearInterval',
  'queueMicrotask'
]

// Utility-process child code (protocol/runtime, entries, smoke entries) is bundled for a
// separate process that has no lifecycle container, no logger, and no database. Importing a
// main-only singleton there fails at runtime — or silently drags winston/Drizzle into the
// child bundle. A resolved-path zone, so relative and aliased specifiers are judged alike;
// the smoke build's entry-graph guard (scripts/utility-process-smoke/hermeticEntryGuardPlugin.ts)
// is the transitive backstop (docs/dev/references/utility-process/README.md).
const MAIN_UTILITY_CHILD_FILES = [
  'src/main/core/utilityProcess/protocol/**/*.ts',
  'src/main/core/utilityProcess/runtime/**/*.ts',
  'src/main/**/utilityEntries/**/*.ts'
]
const UTILITY_CHILD_FILES = [
  ...MAIN_UTILITY_CHILD_FILES,
  'scripts/utility-process-smoke/harness/utilityEntries/**/*.ts'
]
const UTILITY_CHILD_ZONE = {
  target: UTILITY_CHILD_FILES,
  from: [
    'src/main/core/application',
    'src/main/core/lifecycle',
    'src/main/core/logger',
    'src/main/core/paths',
    'src/main/data',
    'src/main/ipc',
    'src/main/services/proxy',
    'src/main/core/utilityProcess/host',
    'src/main/core/utilityProcess/UtilityProcessManager.ts'
  ],
  message:
    'Utility-process child code runs without the main process singletons. Use the child runtime (serveUtilityProcess) and the protocol layer instead; keep host-only code out of the entry graph.'
}
const MAIN_DATA_TEST_FILES = ['src/main/data/**/*.test.*', 'src/main/data/**/__tests__/**']
const DATA_AI_DEVIATION_FILE = 'src/main/data/api/handlers/agentSessionMessages.ts'
const DATA_BELOW_AI_ZONE = {
  target: 'src/main/data',
  from: 'src/main/ai',
  message:
    'data/ sits below ai/ and must not import it; move the module down into data/, utils/ or @shared. architecture/main-process.md §3.'
}
const DATA_BELOW_SERVICES_ZONE = {
  target: 'src/main/data',
  from: 'src/main/services',
  message:
    'data/ sits below services/ and must not import it; move the module down into data/, utils/ or @shared, or move orchestration up into services/. architecture/main-process.md §3.'
}
const DATA_BELOW_FEATURES_ZONE = {
  target: 'src/main/data',
  from: 'src/main/features',
  message:
    'data/ sits below features/ and must not import it; move the module down into data/, utils/ or @shared, or move orchestration up into features/. architecture/main-process.md §3.'
}
// Resolved against the node project: tsconfig.web.json maps @logger / @data/* to renderer files.
const mainBoundarySettings = {
  'import-x/resolver-next': [
    createTypeScriptImportResolver({ project: path.join(ROOT_DIR, 'tsconfig.node.json'), alwaysTryTypes: true })
  ]
}

const mcpProtocolTypes = [
  '@modelcontextprotocol/core',
  '@modelcontextprotocol/core/ext/events',
  '@modelcontextprotocol/core/ext/skills',
  '@modelcontextprotocol/core/ext/tasks'
]

export const overrides = [
  {
    // Bundle guard: the IpcApi zod schema *values* must never enter the renderer
    // bundle. Renderer code may only `import type` from the schema modules.
    files: ['src/renderer/**/*.{ts,tsx,js,jsx}'],
    excludeFiles: ['src/renderer/**/*.test.*', 'src/renderer/**/__tests__/**', 'src/renderer/**/__mocks__/**'],
    rules: {
      'eslint/no-restricted-imports': [
        'error',
        {
          patterns: rendererImportPatterns
        }
      ]
    }
  },
  {
    files: ['src/shared/**/*.{ts,tsx,js,jsx}'],
    rules: {
      'eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceImportPatterns,
            {
              group: ['@cherrystudio/plugin-sdk', '@cherrystudio/plugin-sdk/**', '**/packages/plugin-sdk/**'],
              message: 'Shared code must depend on protocol types, not the plugin SDK.'
            }
          ]
        }
      ]
    }
  },
  {
    // Renderer tests are excluded from the bundle-value guard above, but still must not use MCP v1.
    files: ['src/renderer/**/*.test.*', 'src/renderer/**/__tests__/**', 'src/renderer/**/__mocks__/**'],
    rules: {
      'eslint/no-restricted-imports': [
        'error',
        {
          patterns: [...workspaceImportPatterns, BAN_PLUGIN_SERVER_IN_RENDERER, ...BAN_CONCRETE_PLUGINS_IN_RENDERER]
        }
      ]
    }
  },
  {
    // Import bans for main/preload — see the BAN_* definitions above for each one's rationale.
    //
    // Boundary guard: the main process and preload must not import renderer code.
    // Cross-process symbols belong in `@shared`; main-only symbols in `src/main`.
    // Both the `@renderer` alias and relative `**/renderer/**` paths are banned; the
    // main i18n catalog now lives in `src/main/i18n`, and tests that need renderer
    // catalog data read it from disk (fs) rather than importing it.
    files: ['src/main/**/*.{ts,tsx,js,jsx}', 'src/preload/**/*.{ts,tsx,js,jsx}'],
    rules: {
      'eslint/no-restricted-imports': [
        'error',
        {
          patterns: mainImportPatterns
        }
      ]
    }
  },
  {
    // Child-safe zone: everything that is bundled into a utility process entry. Must come
    // after the src/main block — flat config replaces a rule wholesale, so the main bans are
    // repeated here; the child-only fence is the resolved-path zone.
    files: UTILITY_CHILD_FILES,
    rules: {
      'eslint/no-restricted-imports': ['error', { patterns: utilityImportPatterns }],
      'import-boundaries/no-restricted-paths': ['error', { basePath: ROOT_DIR, zones: [UTILITY_CHILD_ZONE] }]
    }
  },
  {
    files: ['src/main/data/**/*.{ts,tsx,js,jsx}'],
    excludeFiles: [...MAIN_DATA_TEST_FILES, DATA_AI_DEVIATION_FILE],
    rules: {
      'import-boundaries/no-restricted-paths': [
        'error',
        { basePath: ROOT_DIR, zones: [DATA_BELOW_AI_ZONE, DATA_BELOW_SERVICES_ZONE, DATA_BELOW_FEATURES_ZONE] }
      ]
    }
  },
  {
    // Tracked deviation (architecture/main-process.md §7): history-action eligibility needs the runtime driver registry.
    files: [DATA_AI_DEVIATION_FILE],
    rules: {
      'import-boundaries/no-restricted-paths': [
        'error',
        {
          basePath: ROOT_DIR,
          zones: [
            { ...DATA_BELOW_AI_ZONE, except: ['./agentSession/fork/index.ts'] },
            DATA_BELOW_SERVICES_ZONE,
            DATA_BELOW_FEATURES_ZONE
          ]
        }
      ]
    }
  },
  {
    // Workspace packages and repository scripts follow the same workspace import bans as src/.
    files: [
      'packages/**/*.{ts,tsx,mts,mjs}',
      'native/system-speech/**/*.{ts,tsx}',
      'scripts/**/*.{ts,tsx,mts,mjs}',
      'tests/**/*.{ts,tsx}',
      'v2-refactor-temp/**/*.{ts,tsx}'
    ],
    rules: {
      'eslint/no-restricted-imports': [
        'error',
        {
          patterns: workspaceImportPatterns
        }
      ]
    }
  },
  {
    files: ['packages/web-search/src/**/*.ts'],
    excludeFiles: ['packages/web-search/src/**/__tests__/**'],
    rules: {
      'eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            BAN_MCP_SDK_V1,
            BAN_CLASSIC_TYPESCRIPT,
            {
              group: [
                'node:*',
                'electron',
                'electron/**',
                'react',
                'react-native',
                'react-native/**',
                'expo',
                'expo-*',
                '@application',
                '@logger',
                '@main/**',
                '@renderer/**',
                '@shared/**',
                '@data/**',
                '@test-mocks/**',
                '**/src/main/**',
                '**/src/renderer/**',
                '**/src/shared/**',
                '**/src/backend/**'
              ],
              message: 'Web search protocols must use portable dependencies and host-injected transport.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['packages/file-preview/src/**/*.{ts,tsx}'],
    rules: {
      'eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceImportPatterns,
            {
              group: FILE_PREVIEW_HOST_IMPORTS,
              message: 'File preview must use its portable source and host callbacks.'
            }
          ]
        }
      ],
      'syntax/no-restricted-syntax': [
        'error',
        {
          selector: 'MemberExpression[object.name="window"][property.name="api"]',
          message: 'File preview must not access the Electron preload bridge.'
        },
        {
          selector: 'MemberExpression[object.name="window"][property.value="api"]',
          message: 'File preview must not access the Electron preload bridge.'
        }
      ]
    }
  },
  {
    files: ['packages/ui/src/**/*.{ts,tsx}'],
    excludeFiles: ['packages/ui/src/**/*.test.*', 'packages/ui/src/**/__tests__/**'],
    rules: {
      'import-boundaries/no-extraneous-dependencies': [
        'error',
        { devDependencies: false, packageDir: path.join(ROOT_DIR, 'packages/ui') }
      ]
    }
  },
  {
    files: ['packages/file-preview/src/{core,source,selection,documentAnchor,officeZipPreflight}.ts'],
    rules: {
      'eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceImportPatterns,
            {
              group: [
                ...FILE_PREVIEW_HOST_IMPORTS,
                'react',
                'react-dom',
                'react-dom/**',
                '@cherrystudio/ui',
                '@cherrystudio/ui/**',
                './plugins/**',
                './Preview',
                './react'
              ],
              message: 'The preview core has no DOM or React dependencies.'
            }
          ]
        }
      ],
      'no-restricted-globals': ['error', structuredCloneGlobal, 'window', 'document', 'Worker']
    }
  },
  {
    files: ['packages/agent-runtime-pi-durable/src/**/*.ts'],
    rules: {
      'eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceImportPatterns,
            { regex: '(?:^|/)tests(?:/|$)', message: 'Keep Pi Durable test fixtures outside production.' }
          ]
        }
      ]
    }
  },
  {
    files: [
      'packages/agent-runtime-pi-durable/src/behavior/{core,ports,orchestration}/**/*.ts',
      'packages/agent-runtime-pi-durable/tests/{fake,contract}/**/*.ts'
    ],
    excludeFiles: ['**/*.test.ts'],
    rules: {
      'eslint/no-restricted-imports': ['error', AGENT_BEHAVIOR_IMPORTS],
      'syntax/no-restricted-syntax': ['error', ...AGENT_RUNTIME_SELECTORS]
    }
  },
  {
    files: ['packages/agent-runtime-pi-durable/src/behavior/core/**/*.ts'],
    rules: {
      'eslint/no-restricted-imports': agentBehaviorLayer(
        '(?:^|/)(?:ports|orchestration|fake|contract|index|harness|history|runtime)(?:[./]|$)|^(?:\\.\\./)*\\.\\.?/?$',
        'core/ imports only core/.'
      ),
      'syntax/no-restricted-syntax': [
        'error',
        ...AGENT_RUNTIME_SELECTORS,
        ...KEY_MINT_SELECTORS,
        ...CORE_SYNC_SELECTORS,
        {
          selector: 'MemberExpression[property.name=/^(?:localeCompare|toLocale)/]',
          message: 'Core does not depend on the host locale.'
        }
      ],
      'no-restricted-globals': [
        'error',
        structuredCloneGlobal,
        ...['Date', 'Intl', 'crypto', 'performance', 'process', 'fetch', 'globalThis', ...AGENT_BEHAVIOR_TIMERS].map(
          (name) => ({
            name,
            message: CORE_ENVIRONMENT
          })
        )
      ],
      'no-restricted-properties': [
        'error',
        ...structuredCloneProperties,
        { object: 'Math', property: 'random', message: CORE_ENVIRONMENT }
      ]
    }
  },
  {
    files: ['packages/agent-runtime-pi-durable/src/behavior/ports/**/*.ts'],
    rules: {
      'eslint/no-restricted-imports': agentBehaviorLayer(
        '(?:^|/)(?:orchestration|fake|contract|index)(?:[./]|$)|^(?:\\.\\./)*\\.\\.?/?$',
        'ports/ depends only on core/ types.'
      ),
      'syntax/no-restricted-syntax': [
        'error',
        ...AGENT_RUNTIME_SELECTORS,
        {
          selector:
            ':matches(FunctionDeclaration, ClassDeclaration, VariableDeclaration, TSEnumDeclaration, ExpressionStatement)',
          message: 'ports/ holds interfaces and TSDoc only.'
        },
        { selector: "ImportDeclaration[importKind='value']", message: 'ports/ imports types only.' }
      ]
    }
  },
  {
    files: ['packages/agent-runtime-pi-durable/src/behavior/orchestration/**/*.ts'],
    rules: {
      'eslint/no-restricted-imports': agentBehaviorLayer(
        '(?:^|/)(?:fake|contract|index)(?:[./]|$)|^(?:\\.\\./)*\\.\\.?/?$',
        'Orchestration never depends on the fake or the contract.'
      ),
      'syntax/no-restricted-syntax': [
        'error',
        ...AGENT_RUNTIME_SELECTORS,
        ...KEY_MINT_SELECTORS,
        {
          selector:
            "Program > VariableDeclaration[kind!='const'], Program > ExportNamedDeclaration > VariableDeclaration[kind!='const']",
          message: 'Orchestration keeps no module state.'
        },
        { selector: "NewExpression[callee.name='Promise']", message: 'Orchestration waits only through ports.' },
        {
          selector:
            "Program > VariableDeclaration > VariableDeclarator[init.type='NewExpression'], Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator[init.type='NewExpression'], Program > VariableDeclaration > VariableDeclarator[init.type='TSAsExpression'][init.expression.type='NewExpression'], Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator[init.type='TSAsExpression'][init.expression.type='NewExpression']",
          message: 'Orchestration keeps no module state.'
        },
        {
          selector: ':matches(ClassDeclaration, ClassExpression)',
          message: 'Orchestration keeps no instance state; write functions over ports.'
        },
        {
          selector: "MemberExpression[object.name='Promise'][property.name='withResolvers']",
          message: 'Orchestration waits only through ports.'
        }
      ],
      'no-restricted-globals': [
        'error',
        structuredCloneGlobal,
        ...AGENT_BEHAVIOR_TIMERS.map((name) => ({ name, message: 'Orchestration waits only through ports.' }))
      ]
    }
  },
  {
    files: ['packages/agent-runtime-pi-durable/tests/contract/**/*.ts'],
    excludeFiles: ['**/*.test.ts'],
    rules: {
      'eslint/no-restricted-imports': agentBehaviorLayer(
        '(?:^|/)(?:orchestration|fake|index)(?:[./]|$)|^(?:\\.\\./)*\\.\\.?/?$',
        'contract/ depends only on core/ and ports/.'
      )
    }
  },
  {
    files: ['src/renderer/**/*.{ts,tsx,js,jsx}'],
    excludeFiles: RENDERER_IGNORES,
    rules: {
      'import/no-cycle': ['error', { ignoreExternal: true }],
      'import-boundaries/no-cycle': ['error', { ignoreExternal: true }],
      'import/no-self-import': 'error'
    }
  },
  {
    files: SHARED_BUCKET_FILES,
    excludeFiles: RENDERER_IGNORES,
    rules: {
      'import-boundaries/no-restricted-paths': [
        RENDERER_BOUNDARY,
        {
          basePath: ROOT_DIR,
          zones: [
            {
              target: ['src/renderer/components', 'src/renderer/hooks', 'src/renderer/services', 'src/renderer/utils'],
              from: ['src/renderer/pages', 'src/renderer/windows'],
              message: 'Shared buckets must not import pages/windows (reverse layer edge). architecture/renderer.md §7.'
            },
            {
              target: ['src/renderer/hooks', 'src/renderer/services'],
              from: 'src/renderer/components',
              message:
                'hooks/ and services/ sit below components/ and must not import them (reverse layer edge); move the module into components/ or push the shared piece down. architecture/renderer.md §3.'
            },
            {
              target: 'src/renderer/utils',
              from: ['src/renderer/components', 'src/renderer/hooks'],
              message:
                'utils/ is stateless and may call downward infra (data/ipc) but must not import components/hooks or any higher app layer. architecture/renderer.md §3.'
            },
            // @logger is a §2 primitive that physically lives under services/; keep it out of the restricted glob.
            {
              target: 'src/renderer/utils',
              from: [
                'src/renderer/services/!(LoggerService).{ts,tsx,js,jsx}',
                'src/renderer/services/!(LoggerService)/**/*'
              ],
              message: 'utils/ must not import renderer services (except @logger). architecture/renderer.md §3.'
            },
            ...serviceBarrelZones
          ]
        }
      ]
    }
  },
  {
    files: PAGE_FILES,
    excludeFiles: RENDERER_IGNORES,
    rules: {
      'import-boundaries/no-restricted-paths': [
        PAGE_SIBLING,
        {
          basePath: ROOT_DIR,
          zones: [
            {
              target: 'src/renderer/pages',
              from: 'src/renderer/windows',
              message: 'A page must not import a window (reverse edge). architecture/renderer.md §2/§7.'
            },
            ...pageSiblingZones,
            ...serviceBarrelZones
          ]
        }
      ]
    }
  },
  {
    files: ['src/renderer/**/*.{ts,tsx,js,jsx}'],
    excludeFiles: [...RENDERER_IGNORES, ...SHARED_BUCKET_FILES, ...PAGE_FILES],
    rules: {
      'import-boundaries/no-restricted-paths': [
        RENDERER_BOUNDARY,
        {
          basePath: ROOT_DIR,
          zones: [...serviceBarrelZones]
        }
      ]
    }
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...rendererImportPatterns, BAN_RENDERER_CHECKPOINT]
        }
      ]
    },
    excludeFiles: ['src/renderer/**/*.test.*', 'src/renderer/**/__tests__/**', 'src/renderer/**/__mocks__/**']
  },
  {
    files: [
      'src/renderer/**/*.test.{ts,tsx}',
      'src/renderer/**/__tests__/**/*.{ts,tsx}',
      'src/renderer/**/__mocks__/**/*.{ts,tsx}'
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceImportPatterns,
            BAN_PLUGIN_SERVER_IN_RENDERER,
            ...BAN_CONCRETE_PLUGINS_IN_RENDERER,
            BAN_RENDERER_CHECKPOINT
          ]
        }
      ]
    }
  },
  {
    files: [
      'src/renderer/components/plugins/SurfaceDocument.tsx',
      'src/renderer/components/chat/messages/tools/genUi/MessageGenUi.tsx',
      'src/renderer/pages/settings/GenUiSettings.tsx'
    ],
    rules: {
      'no-restricted-imports': ['error', { patterns: [...rendererBase, commandWriter, BAN_RENDERER_CHECKPOINT] }]
    }
  },
  {
    files: ['src/renderer/pages/localAgents/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...rendererImportPatterns,
            {
              regex:
                '^@cherrystudio/agent-runtime-[^/]+(?:$|/(?:launcher|app-server-client|installer|terminal|v1|v2)(?:/|$))',
              message: "Use the package's browser-safe /cli declarations."
            },
            BAN_RENDERER_CHECKPOINT
          ]
        }
      ]
    },
    excludeFiles: ['src/renderer/**/*.test.*', 'src/renderer/**/__tests__/**', 'src/renderer/**/__mocks__/**']
  },
  {
    files: [
      'src/renderer/pages/localAgents/**/*.test.{ts,tsx}',
      'src/renderer/pages/localAgents/**/__tests__/**/*.{ts,tsx}',
      'src/renderer/pages/localAgents/**/__mocks__/**/*.{ts,tsx}',
      'src/shared/ai/localAgent.ts'
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceImportPatterns,
            BAN_PLUGIN_SERVER_IN_RENDERER,
            ...BAN_CONCRETE_PLUGINS_IN_RENDERER,
            {
              regex:
                '^@cherrystudio/agent-runtime-[^/]+(?:$|/(?:launcher|app-server-client|installer|terminal|v1|v2)(?:/|$))',
              message: "Use the package's browser-safe /cli declarations."
            },
            BAN_RENDERER_CHECKPOINT
          ]
        }
      ]
    }
  },
  {
    files: [
      'src/main/services/cliHost/{LocalAgentInstallService,installRecipe,installPolicy,installBinary,uninstall}.ts'
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...mainImportPatterns,
            {
              regex:
                '^@agentclientprotocol/sdk(?:/|$)|(?:^|/)runtime/(?:acp|claudeCode|codex|cursor)/|(?:^|/)cli/cliProgram$',
              message: 'Installers use package component declarations and installed CLI discovery.'
            },
            {
              regex: '^@cherrystudio/agent-runtime-[^/]+(?:$|/(?:launcher|app-server-client|terminal|v1|v2)(?:/|$))',
              message: "Use the package's /cli or /installer entry for installation.",
              allowTypeImports: true
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/main/**/*.{js,mjs,cjs,ts,tsx,mts,cts}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...mainImportPatterns, BAN_ACP_SDK, BAN_VERIFIED_STORAGE_UNLINK]
        }
      ]
    },
    excludeFiles: MAIN_UTILITY_CHILD_FILES
  },
  {
    files: MAIN_UTILITY_CHILD_FILES,
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...utilityImportPatterns, BAN_ACP_SDK, BAN_VERIFIED_STORAGE_UNLINK]
        }
      ]
    }
  },
  {
    files: [
      'src/main/ai/agents/agentOrphanSweep.ts',
      'src/main/ai/runtime/piDurable/PiDurableRuntimeDriver.ts',
      'src/main/ai/runtime/registerDrivers.ts'
    ],
    rules: {
      'no-restricted-imports': ['error', { patterns: [...mainImportPatterns, BAN_ACP_SDK] }]
    }
  },
  {
    files: ['src/main/**/__tests__/*.test.ts', 'src/main/**/*.test.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [...mainTestImportPatterns, BAN_ACP_SDK] }]
    }
  },
  {
    files: ['src/main/data/services/AgentSessionService.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...mainImportPatterns,
            BAN_ACP_SDK,
            BAN_VERIFIED_STORAGE_UNLINK,
            {
              regex: '(?:^|/)agentSessionContextCheckpoint(?:\\.[cm]?[jt]s)?$',
              message: 'AgentSessionService must not query harness checkpoint internals directly.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/main/data/services/AgentSessionMessageService.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...mainImportPatterns,
            BAN_ACP_SDK,
            BAN_VERIFIED_STORAGE_UNLINK,
            {
              regex: '^@main/ai/runtime(?:/|$)',
              message: 'AgentSessionMessageService stays decoupled from runtime drivers.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/main/ai/runtime/{claudeCode,codex,cursor}/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...mainImportPatterns,
            {
              group: ['@agentclientprotocol/sdk', '@agentclientprotocol/sdk/**'],
              message: 'Use the runtime package for protocol operations.'
            },
            {
              group: [
                '@main/ai/runtime/acp/**',
                '../acp/**',
                '../../acp/**',
                '@cherrystudio/agent-runtime-acp',
                '@cherrystudio/agent-runtime-acp/**'
              ],
              message: "Use the runtime's own driver and shared desktop host operations."
            }
          ]
        }
      ]
    }
  },
  {
    files: [
      'src/main/ai/agentSession/childTimelines.ts',
      'src/main/data/services/agentSessionChildArchive.ts',
      'src/main/ai/agentSession/fork/readHistoryActions.ts',
      'src/main/data/api/handlers/agentSessionMessages.ts',
      'src/main/ai/messages/ProjectionSubscriptions.ts'
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...mainImportPatterns,
            {
              regex:
                '(^|/)(application|@application|AgentSessionRuntimeService|durableNativeContext|recoverDurableReplies|PiDurableRuntimeDriver|DurableBackend|pi-durable)(/|$)|/runtime/(pi|claudeCode|piDurable)/',
              message:
                'Archive reads and subscriptions only access product history, checkpoints and projection sources.'
            },
            {
              regex: '.*',
              importNames: ['application', 'runtimeDriverRegistry', 'createPiDurableRuntime', 'openDurableStorage'],
              message: 'History readers receive only the read capability.'
            }
          ],
          paths: [
            {
              name: '@main/ai/agentSession/fork',
              allowImportNames: ['readHistoryActions'],
              message: 'The data/ → ai/ deviation covers only readHistoryActions. architecture/main-process.md §7.'
            }
          ]
        }
      ]
    }
  },
  {
    files: [
      'packages/agent-runtime/src/textPartUpdates.ts',
      'packages/agent-runtime-pi-durable/src/previewTextAppends.ts',
      'packages/agent-runtime-pi-durable/src/toolOutputOps.ts'
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceImportPatterns,
            {
              regex:
                '(^|/)(pi-durable|content|projection|runtime|observation|messageObservation|ThreadMessageProjection|RootMessageProjection|ChildThreadProjection)([/.]|$)',
              message:
                'Preview decoding takes native operations only. Use the projection owner for snapshots and reconciliation.'
            },
            {
              regex: '.*',
              importNames: [
                'ThreadFeed',
                'ThreadSnapshot',
                'RuntimeMessage',
                'CherryUIMessage',
                'MessageProjection',
                'messageObservation',
                'applyMessageParts'
              ],
              message: 'A part operation takes one target. Reconcile a source in its owner.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['packages/agent-runtime/src/stagePartUpdate.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceImportPatterns,
            {
              group: ['**', '!ai', '!./contracts', '!./acceptedToolPart', '!./immutable', '!./textPartUpdates']
            }
          ],
          paths: [
            {
              name: 'ai',
              allowImportNames: ['isToolUIPart']
            },
            {
              name: './contracts',
              allowImportNames: ['LivePartInput', 'RuntimePart', 'RuntimePartEdit']
            },
            {
              name: './acceptedToolPart',
              allowImportNames: ['snapshotToolPart']
            },
            {
              name: './immutable',
              allowImportNames: ['immutable']
            },
            {
              name: './textPartUpdates',
              allowImportNames: ['partEdits']
            }
          ]
        }
      ]
    }
  },
  {
    files: ['packages/agent-runtime/src/textPartUpdates.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...workspaceImportPatterns,
            {
              group: ['**', '!./contracts']
            }
          ],
          paths: [
            {
              name: './contracts',
              allowImportNames: [
                'LivePartInput',
                'MessageObservation',
                'NativePartUpdate',
                'RuntimePartEdit',
                'ObservationPayload',
                'ProjectionEvents'
              ]
            }
          ]
        }
      ],
      'no-restricted-properties': [
        'error',
        {
          property: 'snapshot'
        },
        {
          property: 'readMessage'
        },
        {
          property: 'materialize'
        },
        {
          property: 'message'
        }
      ]
    }
  },
  {
    files: ['src/renderer/hooks/useHistoryReplies.ts', 'src/renderer/hooks/useHistoryRowUpdates.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...rendererImportPatterns,
            {
              regex:
                '(^|/)(swr|DataApiService|useDataApi|useTopicMessages|useAgentSessionParts|useConversationHistoryQuery)(/|$)',
              message: 'Terminal handoff reads one committed reply through ReplyHistory.'
            }
          ]
        }
      ],
      'no-restricted-properties': [
        'error',
        {
          property: 'refresh'
        },
        {
          property: 'mutate'
        }
      ]
    }
  },
  {
    files: ['src/renderer/services/aiTransport/applyLiveParts.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...rendererImportPatterns,
            {
              group: ['**', '!@renderer/types/message', '!@shared/ai/messageProjection', '!@shared/data/types/message']
            }
          ],
          paths: [
            {
              name: '@renderer/types/message',
              allowImportNames: ['MessageTextChange']
            },
            {
              name: '@shared/ai/messageProjection',
              allowImportNames: ['LivePartPatch', 'PartPlacement', 'updatedPartValue']
            },
            {
              name: '@shared/data/types/message',
              allowImportNames: ['CherryMessagePart']
            }
          ]
        }
      ],
      'no-restricted-properties': [
        'error',
        {
          property: 'snapshot'
        },
        {
          property: 'readMessage'
        },
        {
          property: 'materialize'
        }
      ]
    }
  },
  {
    files: ['src/renderer/hooks/agent/useProjectionPart.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...rendererImportPatterns,
            {
              group: ['**', '!react', '!@renderer/types/message', '!@shared/data/types/message']
            }
          ],
          paths: [
            {
              name: '@renderer/types/message',
              allowImportNames: ['ProjectionPartReader']
            },
            {
              name: 'react',
              allowImportNames: ['createContext', 'useCallback', 'use', 'useSyncExternalStore']
            },
            {
              name: '@shared/data/types/message',
              allowImportNames: ['CherryMessagePart']
            }
          ]
        }
      ],
      'no-restricted-properties': [
        'error',
        {
          property: 'snapshot'
        },
        {
          property: 'readMessage'
        },
        {
          property: 'materialize'
        }
      ]
    }
  },
  {
    files: ['src/renderer/pages/agents/useAgentChatRuntimeState.ts', 'src/renderer/services/voice/AutoReadService.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...rendererImportPatterns,
            {
              regex: '(^|/)MessageProjectionService(\\.[cm]?[jt]s)?$',
              message: 'Subscribe to execution snapshots and text appends through the overlay.'
            },
            {
              regex: '.*',
              importNames: ['MessageProjectionService', 'messageProjectionService'],
              message: 'Subscribe to execution snapshots and text appends through the overlay.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/main/services/plugins/registerBuiltinPlugins.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...baseMainImportPatterns, BAN_PI_INTERNALS, BAN_ACP_SDK, BAN_VERIFIED_STORAGE_UNLINK]
        }
      ]
    }
  },
  {
    files: ['src/renderer/{services,hooks,components}/command/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...rendererImportPatterns, BAN_RENDERER_CHECKPOINT, pluginBridgeIsolation]
        }
      ]
    }
  },
  {
    files: ['src/renderer/services/agents/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...rendererImportPatterns,
            BAN_RENDERER_CHECKPOINT,
            pluginBridgeIsolation,
            {
              regex: '(?:^|/)command(?:/|$)',
              message: 'The workspace catalog depends only on IPC and domain data.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/renderer/services/command/index.ts', 'src/renderer/services/command/__tests__/fixtures.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [...rendererImports, BAN_RENDERER_CHECKPOINT, pluginBridgeIsolation] }
      ]
    }
  },
  {
    files: ['src/renderer/services/plugins/uiPluginRegistry.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [...rendererImports, BAN_RENDERER_CHECKPOINT] }]
    }
  },
  {
    files: ['plugins/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: PLUGIN_COMMON_ISOLATION_PATTERNS
        }
      ],
      'no-restricted-properties': [
        'error',
        ...structuredCloneProperties,
        {
          object: 'window',
          property: 'api',
          message: 'Use scoped plugin APIs instead of window.api.'
        },
        {
          object: 'window',
          property: 'electron',
          message: 'Use scoped plugin APIs instead of window.electron.'
        }
      ]
    }
  },
  {
    files: ['plugins/*/vite.config.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...PLUGIN_BASE_PATTERNS,
            { regex: '^@cherrystudio/plugin-[^/]+$', message: PLUGIN_ISOLATION_MESSAGE },
            {
              group: ['@cherrystudio/plugin-*/**', '!@cherrystudio/plugin-cli/vite'],
              message: 'Plugin builds may import the public Vite adapter only.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['plugins/*/src/**/*.{ts,tsx}'],
    excludeFiles: ['plugins/**/__tests__/**', 'plugins/**/*.test.*'],
    rules: {
      'no-restricted-properties': [
        'error',
        ...structuredCloneProperties,
        {
          object: 'window',
          property: 'api',
          message: 'Use scoped plugin APIs instead of window.api.'
        },
        {
          object: 'window',
          property: 'electron',
          message: 'Use scoped plugin APIs instead of window.electron.'
        },
        {
          object: 'window',
          property: 'dispatchEvent',
          message: 'Plugins must use in-module listeners or typed plugin events instead of window.dispatchEvent.'
        },
        {
          object: 'window',
          property: 'localStorage',
          message: 'Use plugin storage instead of window.localStorage.'
        }
      ]
    }
  },
  {
    files: ['packages/protocol/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**', '!./*', '!./**', '!../*', '!../**'],
              message: 'packages/protocol must stay a zero-dependency leaf contract package (relative imports only).'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['packages/protocol/src/domain/mcp.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: mcpProtocolTypes.map((name) => ({
            name,
            allowTypeImports: true,
            message: 'The MCP protocol entry must erase all SDK imports.'
          })),
          patterns: [
            {
              group: ['**', '!./*', '!./**', '!../*', '!../**', ...mcpProtocolTypes.map((id) => '!' + id)],
              message: 'The MCP contract may only compose public SDK types.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['plugins/*/src/contract/**/*.{ts,tsx}', 'plugins/*/src/shared/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...PLUGIN_COMMON_ISOLATION_PATTERNS, PLUGIN_CONTRACT_SHARED_BAN]
        }
      ]
    }
  },
  {
    files: ['packages/plugin-sdk/src/shared/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...workspaceImportPatterns, PLUGIN_CONTRACT_SHARED_BAN]
        }
      ]
    }
  },
  {
    files: ['plugins/*/src/server/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: PLUGIN_SERVER_CHILD_PROCESS_PATHS,
          patterns: [...PLUGIN_COMMON_ISOLATION_PATTERNS, PLUGIN_SERVER_BAN]
        }
      ]
    }
  },
  {
    files: ['packages/plugin-sdk/src/server/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: PLUGIN_SERVER_CHILD_PROCESS_PATHS,
          patterns: [...workspaceImportPatterns, PLUGIN_SERVER_BAN]
        }
      ]
    }
  },
  {
    files: ['plugins/*/src/worker/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...PLUGIN_COMMON_ISOLATION_PATTERNS,
            PLUGIN_WORKER_BAN,
            {
              group: ['@pierre/diffs', '@pierre/diffs/**'],
              message: 'Diff rendering belongs to the host or an isolated page.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['packages/plugin-sdk/src/worker/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [...workspaceImportPatterns, PLUGIN_WORKER_BAN]
        }
      ]
    }
  }
]

export default {
  meta: { name: 'import-boundaries' },
  rules: Object.fromEntries(
    ['no-restricted-paths', 'no-extraneous-dependencies', 'no-cycle'].map((name) => {
      const rule = importX.rules[name]
      return [
        name,
        {
          ...rule,
          create(context) {
            if (name === 'no-cycle') {
              const listeners = rule.create(
                Object.create(context, {
                  settings: { value: cycleSettings },
                  languageOptions: { value: { ...context.languageOptions, parser: dependencyParser } }
                })
              )
              // Oxlint checks the static graph. Follow the omitted literal dynamic edges here.
              return { ImportExpression: listeners.ImportExpression, 'Program:exit': listeners['Program:exit'] }
            }
            const settings = context.filename.includes(path.join('src', 'renderer'))
              ? boundarySettings
              : mainBoundarySettings
            return rule.create(Object.create(context, { settings: { value: settings } }))
          }
        }
      ]
    })
  )
}
