/**
 * Generate React components from SVG files using @svgr/core
 *
 * Supports incremental generation via SHA256 hash cache.
 * Use --force to skip cache and regenerate all files.
 *
 * Modes:
 *   no --type        generate icons, providers, and models in sequence
 *   --type=icons      icons/general/*.svg                     → src/components/icons/general/{name}.tsx      (flat)
 *   --type=providers  generate provider icons, avatars, barrels, catalogs, and loaders
 *   --type=models     generate model icons, avatars, barrels, and loaders
 */
import crypto from 'crypto'
import fs from 'fs/promises'
import path from 'path'

import { transform } from '@svgr/core'

import { generateMeta } from './codegen'
import { detectHasBackground } from './icons-generate-avatars'
import { buildLightDarkSvgMap, ensureViewBox, type LightDarkSvgPair, type LogoType } from './svg-utils'

export type IconType = 'icons' | 'providers' | 'models'

const ICON_TYPES: IconType[] = ['icons', 'providers', 'models']
const HASH_CACHE_FILE = path.join(__dirname, '../.icons-hash.json')
const SOURCE_DIR_MAP: Record<IconType, string> = {
  icons: path.join(__dirname, '../icons/general'),
  providers: path.join(__dirname, '../icons/providers'),
  models: path.join(__dirname, '../icons/models')
}

const OUTPUT_DIR_MAP: Record<IconType, string> = {
  icons: path.join(__dirname, '../src/components/icons/general'),
  providers: path.join(__dirname, '../src/components/icons/providers'),
  models: path.join(__dirname, '../src/components/icons/models')
}

const MANUAL_LOGO_DIRS: Record<LogoType, readonly string[]> = {
  providers: ['opencode'],
  models: []
}

type HashCache = Record<string, string>

async function loadHashCache(): Promise<HashCache> {
  try {
    const data = await fs.readFile(HASH_CACHE_FILE, 'utf-8')
    return JSON.parse(data)
  } catch {
    return {}
  }
}

async function saveHashCache(cache: HashCache): Promise<void> {
  await fs.writeFile(HASH_CACHE_FILE, JSON.stringify(cache, null, 2), 'utf-8')
}

function computeHash(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}

function parseTypeArg(): IconType | null {
  const arg = process.argv.find((item) => item.startsWith('--type='))
  if (!arg) return null

  const value = arg.split('=')[1]
  if (value === 'icons' || value === 'providers' || value === 'models') return value

  throw new Error(`Invalid --type value: ${value}. Use "icons", "providers", or "models".`)
}

export function resolveIconTypes(requestedType: IconType | null): IconType[] {
  return requestedType ? [requestedType] : [...ICON_TYPES]
}

export function resolveActiveLogoDirs(type: LogoType, generatedDirNames: Iterable<string>): Set<string> {
  return new Set([...generatedDirNames, ...MANUAL_LOGO_DIRS[type]])
}

function parseOnlyArg(): Set<string> | null {
  const arg = process.argv.find((item) => item.startsWith('--only='))
  if (!arg) return null

  const values = arg
    .split('=')[1]
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

  return values.length > 0 ? new Set(values) : null
}

function matchesOnly(only: Set<string> | null, dirName: string, filename: string): boolean {
  if (!only) return true

  const basename = filename.replace(/\.svg$/, '')
  return only.has(dirName) || only.has(basename)
}

async function ensureOutputDir(type: IconType): Promise<string> {
  const outputDir = OUTPUT_DIR_MAP[type]
  await fs.mkdir(outputDir, { recursive: true })
  return outputDir
}

/**
 * Convert filename to PascalCase component name
 * Handle numeric prefix: 302ai -> Ai302
 */
function toPascalCase(filename: string): string {
  const name = filename.replace(/\.svg$/, '')
  if (name === 'serpkite') return 'SerpKite'
  if (name === 'tinyfish') return 'TinyFish'

  if (/^\d/.test(name)) {
    const match = name.match(/^(\d+)(.*)$/)
    if (match) {
      const [, numbers, rest] = match
      const restCamel = rest.replace(/-([a-z])/g, (_, char) => char.toUpperCase())
      return restCamel.charAt(0).toUpperCase() + restCamel.slice(1) + numbers
    }
  }

  // Convert kebab-case to PascalCase: aws-bedrock -> AwsBedrock
  return name
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('')
}

/**
 * Extract the most prominent fill color from SVG content.
 */
export function extractColorPrimary(svgContent: string): string {
  const fills = [...svgContent.matchAll(/(?:fill|stroke)=["']([^"']+)["']/g)]
  const colorCounts = new Map<string, number>()

  for (const [, color] of fills) {
    if (color === 'none' || color === 'currentColor' || color.startsWith('url(') || color.startsWith('var(')) continue
    if (/^(?:white|#fff(?:fff)?|#FFFFFF)$/i.test(color)) continue
    colorCounts.set(color, (colorCounts.get(color) || 0) + 1)
  }

  if (colorCounts.size === 0) return '#000000'

  let maxColor = '#000000'
  let maxCount = 0
  for (const [color, count] of colorCounts) {
    if (count > maxCount) {
      maxColor = color
      maxCount = count
    }
  }

  // Normalize named colors
  if (/^black$/i.test(maxColor)) return '#000000'
  return maxColor
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function collectStaticSvgReferences(jsCode: string): Set<string> {
  const references = new Set<string>()

  for (const [, id] of jsCode.matchAll(/\bid="([^"]+)"/g)) {
    references.add(id)
  }

  for (const [, id] of jsCode.matchAll(/url\(#([^)]+)\)/g)) {
    references.add(id)
  }

  for (const [, id] of jsCode.matchAll(/\b(?:href|xlinkHref)="#([^"]+)"/g)) {
    references.add(id)
  }

  return references
}

function scopeStaticSvgReferences(jsCode: string, componentName: string): string {
  const references = collectStaticSvgReferences(jsCode)
  if (references.size === 0) return jsCode

  let scopedCode = jsCode.replace(
    `import type { SVGProps } from 'react'`,
    `import { type SVGProps, useId } from 'react'`
  )

  for (const id of references) {
    const escapedId = escapeRegExp(id)
    scopedCode = scopedCode
      .replace(new RegExp(`\\bid="${escapedId}"`, 'g'), `id={\`\${iconId}-${id}\`}`)
      .replace(new RegExp(`="url\\(#${escapedId}\\)"`, 'g'), `={\`url(#\${iconId}-${id})\`}`)
      .replace(new RegExp(`(['"])url\\(#${escapedId}\\)\\1`, 'g'), `\`url(#\${iconId}-${id})\``)
      .replace(new RegExp(`\\bhref="#${escapedId}"`, 'g'), `href={\`#\${iconId}-${id}\`}`)
      .replace(new RegExp(`\\bxlinkHref="#${escapedId}"`, 'g'), `xlinkHref={\`#\${iconId}-${id}\`}`)
  }

  const componentStart = `const ${componentName}: IconComponent = (props: SVGProps<SVGSVGElement>) => (`
  const componentEnd = `\n)\nexport { ${componentName} }`

  if (!scopedCode.includes(componentStart) || !scopedCode.includes(componentEnd)) {
    throw new Error(`Unable to scope SVG ids for ${componentName}: unexpected generated component shape`)
  }

  return scopedCode
    .replace(
      componentStart,
      `const ${componentName}: IconComponent = (props: SVGProps<SVGSVGElement>) => {\n  const iconId = useId()\n\n  return (`
    )
    .replace(componentEnd, `\n  )\n}\nexport { ${componentName} }`)
}

/**
 * Run SVGR transform on SVG content, return TSX code.
 */
async function svgrTransform(svgCode: string, componentName: string): Promise<string> {
  const processedSvg = ensureViewBox(svgCode)

  let jsCode = await transform(
    processedSvg,
    {
      plugins: ['@svgr/plugin-svgo', '@svgr/plugin-jsx', '@svgr/plugin-prettier'],
      icon: true,
      typescript: true,
      prettier: true,
      prettierConfig: {
        singleQuote: true,
        semi: false,
        printWidth: 120,
        tabWidth: 2,
        useTabs: false,
        endOfLine: 'lf',
        bracketSameLine: false,
        bracketSpacing: true
      },
      jsxRuntime: 'automatic',
      svgoConfig: {
        plugins: [
          {
            name: 'removeForeignObject',
            fn: () => ({
              element: {
                enter: (node: any, parentNode: any) => {
                  if (node.name === 'foreignObject') {
                    parentNode.children = parentNode.children.filter((c: any) => c !== node)
                  }
                }
              }
            })
          },
          {
            name: 'preset-default',
            params: {
              overrides: {
                removeViewBox: false,
                convertPathData: false
              }
            }
          },
          {
            name: 'prefixIds',
            params: {
              prefix: componentName.toLowerCase()
            }
          }
        ]
      }
    },
    { componentName }
  )

  // Add named export
  jsCode = jsCode.replace(
    `export default ${componentName}`,
    `export { ${componentName} }\nexport default ${componentName}`
  )

  // Add IconComponent type annotation
  jsCode = jsCode.replace(
    `import type { SVGProps } from 'react'`,
    `import type { SVGProps } from 'react'\n\nimport type { IconComponent } from '../../types'`
  )
  jsCode = jsCode.replace(`const ${componentName} =`, `const ${componentName}: IconComponent =`)
  jsCode = scopeStaticSvgReferences(jsCode, componentName)

  return jsCode
}

/**
 * Generate flat icon component (for --type=icons)
 */
async function generateFlatIcon(
  svgPath: string,
  outputDir: string,
  componentName: string,
  outputFilename: string
): Promise<void> {
  const svgCode = await fs.readFile(svgPath, 'utf-8')
  let jsCode = await svgrTransform(svgCode, componentName)
  jsCode = jsCode.replace(`from '../../types'`, `from '../types'`)
  await fs.writeFile(path.join(outputDir, outputFilename), jsCode, 'utf-8')
}

function shareInlinePng(lightTsx: string, darkTsx: string) {
  const pngHref = /\b(xlinkHref|href)="(data:image\/png;base64,[A-Za-z0-9+/=]+)"/g
  const darkPngs = new Set(Array.from(darkTsx.matchAll(pngHref), (match) => match[2]))
  const inlinePng = Array.from(lightTsx.matchAll(pngHref), (match) => match[2]).find((png) => darkPngs.has(png))
  if (!inlinePng) return

  const importSharedPng = (tsx: string) => {
    const updated = tsx.replace(pngHref, (attribute, name, value) =>
      value === inlinePng ? `${name}={inlinePng}` : attribute
    )
    return `import { inlinePng } from './inline-png'\n${updated}`
  }

  return { inlinePng, light: importSharedPng(lightTsx), dark: importSharedPng(darkTsx) }
}

async function hasLogoOutputs(logoDir: string, hasDark: boolean): Promise<boolean> {
  const files: string[] = await fs.readdir(logoDir).catch(() => [])
  if (!files.includes('light.tsx') || files.includes('dark.tsx') !== hasDark) return false
  if (!hasDark || files.includes('inline-png.ts')) return true

  // Shared PNGs are optional, but both themes import the sibling when one was generated.
  const light = await fs.readFile(path.join(logoDir, 'light.tsx'), 'utf-8')
  return !light.includes('./inline-png')
}

/**
 * Generate per-logo directory with light.tsx + optional dark.tsx + meta.ts.
 * Return the new hash, or undefined on a cache hit.
 *
 * When the logo has no dedicated dark variant (pair.dark === null), no dark.tsx
 * is emitted. The public CompoundIcon API remains uniform through the component
 * `variant` prop; missing dark assets fall back to the light SVG internally.
 */
export async function generateLogoDirDual(
  pair: LightDarkSvgPair,
  outputDir: string,
  dirName: string,
  componentName: string,
  cachedHash?: string
): Promise<string | undefined> {
  const logoDir = path.join(outputDir, dirName)
  const lightSvg = await fs.readFile(pair.light, 'utf-8')
  const darkSvg = pair.dark ? await fs.readFile(pair.dark, 'utf-8') : null
  const hash = computeHash(`light:${lightSvg}\ndark:${darkSvg ?? '<no-dark>'}`)
  if (cachedHash === hash && (await hasLogoOutputs(logoDir, pair.dark !== null))) return

  await fs.mkdir(logoDir, { recursive: true })
  const lightTsx = await svgrTransform(lightSvg, `${componentName}Light`)
  const darkTsx = darkSvg !== null ? await svgrTransform(darkSvg, `${componentName}Dark`) : null
  const shared = darkTsx ? shareInlinePng(lightTsx, darkTsx) : undefined
  const inlinePngPath = path.join(logoDir, 'inline-png.ts')

  if (shared) await fs.writeFile(inlinePngPath, `export const inlinePng = '${shared.inlinePng}'\n`, 'utf-8')
  await fs.writeFile(path.join(logoDir, 'light.tsx'), shared?.light ?? lightTsx, 'utf-8')
  if (darkTsx) {
    await fs.writeFile(path.join(logoDir, 'dark.tsx'), shared?.dark ?? darkTsx, 'utf-8')
  } else {
    await fs.rm(path.join(logoDir, 'dark.tsx'), { force: true })
  }
  if (!shared) await fs.rm(inlinePngPath, { force: true })

  let colorPrimary = extractColorPrimary(lightSvg)
  if (/^black$/i.test(colorPrimary)) colorPrimary = '#000000'

  generateMeta({
    outPath: path.join(logoDir, 'meta.ts'),
    dirName,
    colorPrimary,
    colorScheme: 'color',
    artworkKind: detectHasBackground(pair.light) ? 'tile' : undefined
  })
  return hash
}

async function removeStaleLogoDirs(outputDir: string, activeDirNames: Set<string>): Promise<number> {
  const entries = await fs.readdir(outputDir, { withFileTypes: true }).catch(() => [])
  let removed = 0

  for (const entry of entries) {
    if (!entry.isDirectory() || activeDirNames.has(entry.name)) continue

    const logoDir = path.join(outputDir, entry.name)
    const hasGeneratedIcon = await fs
      .stat(path.join(logoDir, 'light.tsx'))
      .then(() => true)
      .catch(() => false)

    if (!hasGeneratedIcon) continue
    await fs.rm(logoDir, { recursive: true, force: true })
    removed++
  }

  return removed
}

/**
 * Generate flat index.ts (for --type=icons)
 */
async function generateFlatIndex(outputDir: string, components: Array<{ filename: string; componentName: string }>) {
  const exports = components
    .map(({ filename, componentName }) => {
      const basename = filename.replace('.tsx', '')
      return `export { ${componentName} } from './${basename}'`
    })
    .sort()
    .join('\n')

  const indexContent = `/**
 * Auto-generated icon exports
 * Do not edit manually
 *
 * Generated at: ${new Date().toISOString()}
 * Total icons: ${components.length}
 */

${exports}
`
  await fs.writeFile(path.join(outputDir, 'index.ts'), indexContent, 'utf-8')
}

/**
 * Main function
 */
async function generateType(type: IconType, force: boolean, only: Set<string> | null) {
  console.log(
    `Starting icon generation (type: ${type})${force ? ' [FORCE]' : ''}${only ? ` [ONLY: ${[...only].join(', ')}]` : ''}...\n`
  )

  const outputDir = await ensureOutputDir(type)

  if (type === 'providers' || type === 'models') {
    const svgMap = buildLightDarkSvgMap(type)
    console.log(`Found ${svgMap.size} light/dark SVG pairs in ${SOURCE_DIR_MAP[type]}\n`)
    if (!only) {
      const removedStale = await removeStaleLogoDirs(outputDir, resolveActiveLogoDirs(type, svgMap.keys()))
      if (removedStale > 0)
        console.log(`Removed ${removedStale} stale generated icon director${removedStale === 1 ? 'y' : 'ies'}\n`)
    }

    const hashCache = await loadHashCache()
    const newHashCache: HashCache = { ...hashCache }
    let generated = 0
    let skipped = 0

    for (const [dirName, pair] of svgMap) {
      // dirName is camelCase; we need the original file basename for componentName
      const baseFile = path.basename(pair.light)
      if (!matchesOnly(only, dirName, baseFile)) continue

      const componentName = toPascalCase(baseFile)

      try {
        const cacheKey = `${type}:${baseFile}`
        const cachedHash = force ? undefined : hashCache[cacheKey]
        const hash = await generateLogoDirDual(pair, outputDir, dirName, componentName, cachedHash)
        if (hash === undefined) {
          skipped++
          continue
        }

        newHashCache[cacheKey] = hash
        generated++
        console.log(`  ${baseFile} -> ${componentName}{Light${pair.dark ? ',Dark' : ''}}`)
      } catch (error) {
        console.error(`  Failed to process ${dirName}:`, error)
      }
    }

    await saveHashCache(newHashCache)
    console.log(`\nGeneration complete! ${generated} generated, ${skipped} unchanged (cached)`)

    const { generateAvatars } = await import('./icons-generate-avatars')
    generateAvatars({ iconType: type, only })
    return
  }

  // type === 'icons' — flat mode
  const inputDir = SOURCE_DIR_MAP[type]
  const inputStat = await fs.stat(inputDir).catch(() => null)
  if (!inputStat || !inputStat.isDirectory()) {
    throw new Error(`Source directory not found for type=${type}. Expected: ${inputDir}`)
  }

  const files = await fs.readdir(inputDir)
  const svgFiles = files.filter((f) => f.endsWith('.svg'))
  console.log(`Found ${svgFiles.length} SVG files in ${inputDir}\n`)

  const hashCache = await loadHashCache()
  const newHashCache: HashCache = { ...hashCache }
  const components: Array<{ filename: string; componentName: string }> = []
  let skipped = 0

  for (const svgFile of svgFiles) {
    const svgPath = path.join(inputDir, svgFile)
    const componentName = toPascalCase(svgFile)
    const baseName = svgFile.replace(/\.svg$/, '')
    const outputFilename = baseName + '.tsx'

    try {
      const svgContent = await fs.readFile(svgPath, 'utf-8')
      const cacheKey = `${type}:${svgFile}`
      const hash = computeHash(svgContent)
      const outputPath = path.join(outputDir, outputFilename)
      const outputExists = await fs
        .stat(outputPath)
        .then(() => true)
        .catch(() => false)

      if (!force && hashCache[cacheKey] === hash && outputExists) {
        components.push({ filename: outputFilename, componentName })
        skipped++
        continue
      }

      await generateFlatIcon(svgPath, outputDir, componentName, outputFilename)
      components.push({ filename: outputFilename, componentName })
      newHashCache[cacheKey] = hash
      console.log(`  ${svgFile} -> ${componentName}`)
    } catch (error) {
      console.error(`  Failed to process ${svgFile}:`, error)
    }
  }

  await saveHashCache(newHashCache)

  console.log('\nGenerating index.ts...')
  await generateFlatIndex(outputDir, components)

  const generated = components.length - skipped
  console.log(
    `\nGeneration complete! ${generated} generated, ${skipped} unchanged (cached), ${svgFiles.length - components.length} failed`
  )
}

async function main() {
  const requestedType = parseTypeArg()
  const force = process.argv.includes('--force')
  const only = parseOnlyArg()

  if (only && requestedType !== 'providers' && requestedType !== 'models') {
    throw new Error('--only requires --type=providers or --type=models.')
  }

  for (const type of resolveIconTypes(requestedType)) {
    await generateType(type, force, only)
  }
}

if (require.main === module) {
  void main()
}
