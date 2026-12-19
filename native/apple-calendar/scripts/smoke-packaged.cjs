const { spawnSync } = require('node:child_process')
const { existsSync, statSync } = require('node:fs')
const { basename, join, resolve } = require('node:path')

const calendarEntitlement = 'com.apple.security.personal-information.calendars'
const accessStatuses = new Set(['not-determined', 'full-access', 'write-only', 'denied', 'restricted'])
const expectedTools = ['calendars_list', 'events_create', 'events_delete', 'events_fetch', 'events_update']
const supportedArchitectures = new Set(['arm64', 'x86_64'])

/** Each entitlement key with its value: `true`, `false`, or the opening tag of any other value. */
function parseEntitlements(output) {
  return Object.fromEntries(
    [...output.matchAll(/<key>\s*([^<]+?)\s*<\/key>\s*(<[^>]+>)/g)].map(([, key, value]) => [
      key,
      /^<true\s*\/>$/.test(value) ? true : /^<false\s*\/>$/.test(value) ? false : value
    ])
  )
}

/** The helper runs with the hardened runtime, so it must hold the calendar entitlement and nothing else. */
function assertCalendarEntitlementOnly(entitlements) {
  const keys = Object.keys(entitlements)
  if (keys.length !== 1 || keys[0] !== calendarEntitlement) {
    throw new Error(`Packaged helper must hold only ${calendarEntitlement}, found: ${keys.join(', ') || 'none'}`)
  }
  // A Boolean entitlement set to false grants nothing.
  if (entitlements[calendarEntitlement] !== true) {
    throw new Error(`Packaged helper must set ${calendarEntitlement} to true`)
  }
}

function parseMachOArchitectures(output) {
  const architectures = [...new Set(output.trim().split(/\s+/).filter(Boolean))].sort()
  if (architectures.length === 0 || architectures.some((architecture) => !supportedArchitectures.has(architecture))) {
    throw new Error('Unable to read Mach-O architectures')
  }
  return architectures
}

function run(command, args, errorMessage) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.error || result.status !== 0) throw new Error(errorMessage)
  return result
}

function readStatus(helperPath) {
  const result = run(helperPath, ['status'], 'Apple Calendar helper status failed')
  const { status } = JSON.parse(result.stdout)
  if (!accessStatuses.has(status)) throw new Error(`Unknown calendar access status: ${status}`)
  return status
}

/** Checks the stdio MCP contract; the tool call must succeed exactly when access is granted. */
function assertMcpContract(responses, status) {
  const byId = new Map(responses.map((response) => [response.id, response]))
  if (byId.get(1)?.result?.serverInfo?.name !== 'cherry-apple-calendar') throw new Error('Invalid initialize response')
  const tools = (byId.get(2)?.result?.tools ?? []).map((tool) => tool.name).sort()
  if (tools.join(',') !== expectedTools.join(',')) throw new Error(`Unexpected tools: ${tools.join(', ')}`)
  const call = byId.get(3)?.result
  if (typeof call?.isError !== 'boolean' || typeof call.content?.[0]?.text !== 'string') {
    throw new Error('Invalid tools/call response')
  }
  if (call.isError !== (status !== 'full-access')) {
    throw new Error(`calendars_list returned isError=${call.isError} while access is ${status}`)
  }
  if (call.isError && !call.content[0].text.includes('Do not make up events')) {
    throw new Error('calendars_list did not return access guidance')
  }
  return tools
}

function probeHelper(helperPath) {
  const status = readStatus(helperPath)
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'calendars_list', arguments: {} } }
  ]
  const result = spawnSync(helperPath, [], {
    encoding: 'utf8',
    input: messages.map((message) => `${JSON.stringify(message)}\n`).join(''),
    maxBuffer: 1024 * 1024,
    timeout: 30_000
  })
  if (result.error || result.status !== 0) throw new Error('Apple Calendar helper server failed')
  const responses = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const tools = assertMcpContract(responses, status)
  return { status, tools }
}

function main(argv = process.argv.slice(2)) {
  if (process.platform !== 'darwin') throw new Error('macOS is required for the Apple Calendar helper smoke')
  const args = argv.filter((arg) => arg !== '--')
  if (args.length === 1 && args[0] === '--native') {
    const helperPath = resolve(__dirname, `../dist/native/darwin-${process.arch}/cherry-apple-calendar`)
    process.stdout.write(`${JSON.stringify(probeHelper(helperPath))}\n`)
    return
  }
  if (args.length !== 1) throw new Error('Expected --native or one packaged Cherry Studio .app')
  const appPath = resolve(args[0])
  const helperPath = join(appPath, 'Contents', 'Helpers', 'cherry-apple-calendar')
  const helper = statSync(helperPath)
  if (!helper.isFile() || (helper.mode & 0o100) === 0) throw new Error('Packaged helper is not executable')
  if (!existsSync(join(appPath, 'Contents', 'Resources', 'licenses', 'apple-calendar', 'LICENSE-iMCP.md')))
    throw new Error('Packaged app is missing the iMCP license for the calendar helper')

  for (const signatureArgs of [
    ['--verify', '--deep', '--strict', appPath],
    ['--verify', '--strict', helperPath]
  ]) {
    run('/usr/bin/codesign', signatureArgs, 'Packaged code signature verification failed')
  }
  const signature = run(
    '/usr/bin/codesign',
    ['--display', '--verbose=2', helperPath],
    'Unable to read helper signature'
  )
  if (!/flags=.*\bruntime\b/.test(signature.stderr))
    throw new Error('Packaged helper is not signed with the hardened runtime')

  const entitlementsResult = run(
    '/usr/bin/codesign',
    ['--display', '--entitlements', '-', '--xml', helperPath],
    'Unable to inspect packaged helper entitlements'
  )
  const entitlements = parseEntitlements(`${entitlementsResult.stdout}\n${entitlementsResult.stderr}`)
  assertCalendarEntitlementOnly(entitlements)

  const infoPlist = join(appPath, 'Contents', 'Info.plist')
  const usage = run(
    '/usr/bin/plutil',
    ['-extract', 'NSCalendarsFullAccessUsageDescription', 'raw', '-o', '-', infoPlist],
    'Packaged app is missing its calendar usage description'
  ).stdout.trim()
  if (!usage) throw new Error('Packaged app has an empty calendar usage description')
  const executableName = run(
    '/usr/bin/plutil',
    ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', infoPlist],
    'Unable to read packaged app executable'
  ).stdout.trim()
  if (!executableName || basename(executableName) !== executableName) throw new Error('Invalid packaged app executable')
  const helperArchitectures = parseMachOArchitectures(
    run('/usr/bin/lipo', ['-archs', helperPath], 'Unable to inspect packaged helper architectures').stdout
  )
  const appArchitectures = parseMachOArchitectures(
    run('/usr/bin/lipo', ['-archs', join(appPath, 'Contents', 'MacOS', executableName)], 'Unable to inspect app').stdout
  )
  if (helperArchitectures.join(',') !== appArchitectures.join(',')) {
    throw new Error(`Helper architectures ${helperArchitectures} do not match app architectures ${appArchitectures}`)
  }

  process.stdout.write(
    `${JSON.stringify({
      executable: true,
      signatureVerified: true,
      hardenedRuntime: true,
      entitlements,
      architectures: helperArchitectures,
      ...probeHelper(helperPath)
    })}\n`
  )
}

exports.assertCalendarEntitlementOnly = assertCalendarEntitlementOnly
exports.assertMcpContract = assertMcpContract
exports.main = main
exports.parseEntitlements = parseEntitlements

if (require.main === module) main()
