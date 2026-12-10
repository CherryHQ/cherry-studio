import { readdir, readFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'

const packageRoot = resolve(import.meta.dirname, '..')
const expectedExports = ['./adapters', './catalog', './contracts', './discovery']
const forbiddenPackages = new Set(['react', 'react-native', 'expo', 'electron', '@shared', '@logger'])
const forbiddenGlobals = /^(?:Buffer|process|__dirname|__filename)$/
const nodeBuiltins = new Set(builtinModules)

// Skip comments and plain string literals when looking for identifiers.
const sourceTokens =
  /(?<comment>\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)|(?<literal>'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\$]|\$(?!\{))*`)|[$\w]+|\S/g

function isForbiddenImport(specifier) {
  const packageName = specifier.split('/')[0]
  return (
    forbiddenPackages.has(packageName) ||
    specifier.startsWith('@/') ||
    specifier.startsWith('expo-') ||
    specifier.startsWith('node:') ||
    nodeBuiltins.has(specifier) ||
    nodeBuiltins.has(packageName)
  )
}

function isSelfBarrelImport(file, specifier) {
  if (!specifier.startsWith('.')) return false
  const directory = dirname(file)
  const target = resolve(directory, specifier)
  return target === directory || target === join(directory, 'index') || target === join(directory, 'index.ts')
}

async function checkSource(file) {
  const source = await readFile(file, 'utf8')
  const issues = new Set()
  let previousToken
  let tokenBeforePrevious

  for (const match of source.matchAll(sourceTokens)) {
    const { comment, literal } = match.groups
    if (comment) continue
    const token = match[0]
    if (forbiddenGlobals.test(token)) issues.add(`global:${token}`)

    const isModuleSpecifier =
      previousToken === 'from' ||
      previousToken === 'import' ||
      (previousToken === '(' && (tokenBeforePrevious === 'import' || tokenBeforePrevious === 'require'))
    if (literal && isModuleSpecifier) {
      const specifier = literal.slice(1, -1)
      if (isForbiddenImport(specifier)) issues.add(specifier)
      if (isSelfBarrelImport(file, specifier)) issues.add(`self-barrel:${specifier}`)
    }

    tokenBeforePrevious = previousToken
    previousToken = token
  }

  return [...issues].map((issue) => `${relative(packageRoot, file)} -> ${issue}`)
}

const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
const violations = []
const actualExports = Object.keys(manifest.exports ?? {}).sort()
if (JSON.stringify(actualExports) !== JSON.stringify(expectedExports)) {
  violations.push(`package.json exports must be exactly ${expectedExports.join(', ')}`)
}
for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
  const names = Object.keys(manifest[field] ?? {})
  if (names.length > 0) violations.push(`package.json ${field} must be empty: ${names.join(', ')}`)
}

for (const entry of await readdir(join(packageRoot, 'src'), { recursive: true, withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith('.ts')) {
    violations.push(...(await checkSource(join(entry.parentPath, entry.name))))
  }
}

if (violations.length > 0) {
  console.error(`Voice runtime boundary violations:\n${violations.sort().join('\n')}`)
  process.exitCode = 1
}
