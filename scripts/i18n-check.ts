import * as fs from 'fs'
import * as path from 'path'

import { API } from '@typescript/native/sync'

import { checkTranslationValues, discoverPluginLocaleDirectories } from './i18n-check-values'
import { checkTranslationKeyFormat } from './i18n-key-format'
import { collectMainTranslationKeys } from './i18n-main-keys'
import { type LocaleKeySpec, localeKeySpec, pluralStems } from './i18n-plurals'
import { collectRendererTranslationKeys } from './i18n-renderer-keys'
import { sortedObjectByKeys } from './sort'

const baseLocale = process.env.TRANSLATION_BASE_LOCALE ?? 'en-us'
const baseFileName = `${baseLocale}.json`

const rendererSrcDir = path.join(__dirname, '../src/renderer')
const rendererLocalesDir = path.join(__dirname, '../src/renderer/i18n/locales')
// Pre-boot relocation window initializes its own standalone i18n catalog (`windows/userDataRelocation/i18n`).
const rendererExcludedDirs = new Set([path.join(rendererSrcDir, 'windows/userDataRelocation')])
const mainI18nDir = path.join(__dirname, '../src/main/i18n')
const mainSrcDir = path.join(__dirname, '../src/main')
const filePreviewLocalesDir = path.join(__dirname, '../packages/file-preview/src/locales')

/** Catalogs are flat: every key is a dotted path mapping straight to its translated string. */
type I18N = { [key: string]: string }

/**
 * 检查目标文件的键集合是否符合预期（缺键、多键、值不是字符串都会抛错）。
 * 预期键集合为基准模板的键，加上目标语言自身的复数形式（见 i18n-plurals.ts）。
 */
function checkKeys(target: I18N, spec: LocaleKeySpec): void {
  for (const key of spec.required) {
    if (!(key in target)) {
      throw new Error(`缺少属性 ${key}`)
    }
  }

  for (const targetKey in target) {
    if (!spec.allowed.has(targetKey)) {
      throw new Error(`多余属性 ${targetKey}`)
    }
    if (typeof target[targetKey] !== 'string') {
      throw new Error(`属性 ${targetKey} 不是字符串，catalog 必须是扁平的 key -> string`)
    }
  }
}

function isSortedI18N(obj: I18N): boolean {
  return JSON.stringify(obj) === JSON.stringify(sortedObjectByKeys(obj))
}

function readI18N(filePath: string): I18N {
  if (!fs.existsSync(filePath)) {
    throw new Error(`文件 ${filePath} 不存在，请检查路径或文件名`)
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  } catch (error) {
    throw new Error(`解析 ${filePath} 出错。${error}`)
  }
}

/**
 * 校验一组翻译文件：基准模板有序，其余文件有序且与基准键集合完全一致。
 *
 * @param label 分组名（用于报错信息，如 renderer / main）
 * @param baseFilePath 基准模板文件
 * @param files 该组需要校验的全部翻译文件（含基准模板本身）
 */
function checkCatalog(label: string, baseFilePath: string, files: string[]): I18N {
  const baseJson = readI18N(baseFilePath)
  checkTranslationKeyFormat(Object.keys(baseJson))

  if (!isSortedI18N(baseJson)) {
    throw new Error(`[${label}] 主模板 ${path.basename(baseFilePath)} 的键值未按字典序排序。`)
  }

  for (const filePath of files) {
    if (path.resolve(filePath) === path.resolve(baseFilePath)) continue
    const targetJson = readI18N(filePath)
    checkTranslationKeyFormat(Object.keys(targetJson))
    if (!isSortedI18N(targetJson)) {
      throw new Error(`[${label}] 翻译文件 ${path.basename(filePath)} 的键值未按字典序排序。`)
    }
    try {
      checkKeys(targetJson, localeKeySpec(baseJson, filePath))
    } catch (e) {
      console.error(e)
      throw new Error(`[${label}] 在检查 ${filePath} 时出错`)
    }
  }

  return baseJson
}

function listJsonFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => path.join(dir, file))
}

function collectSourceFiles(dir: string, acc: string[] = [], excludedDirs?: ReadonlySet<string>): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      // Skip test folders, isolated sub-catalogs, and the i18n module itself (the catalog is the source of truth there).
      if (entry.name === '__tests__' || entry.name === 'i18n' || excludedDirs?.has(fullPath)) continue
      collectSourceFiles(fullPath, acc, excludedDirs)
    } else if (/\.tsx?$/.test(entry.name) && !/\.(?:test|spec)\.tsx?$/.test(entry.name)) {
      acc.push(fullPath)
    }
  }
  return acc
}

/**
 * Verify that every `t('some.key')` call in files that import `t` from `@main/i18n`
 * resolves to a string in the main catalog. This catches the common drift where main code
 * starts using a key the small main catalog does not carry. Files that store
 * diagnostics as LocalizableMessage objects spend their keys as `key:` property
 * literals instead, so those literals are collected the same way.
 *
 * A non-literal key — `t(someVar)`, a template string, a ternary — cannot be checked
 * against the catalog statically, so it is reported as a loud failure rather than skipped
 * silently: main code must use literal keys so this guard can cover them.
 */
function checkMainKeyCoverage(mainBaseJson: I18N): void {
  using api = new API()
  const missing = new Set<string>()
  const dynamic = new Set<string>()
  for (const file of collectSourceFiles(mainSrcDir)) {
    const content = fs.readFileSync(file, 'utf-8')
    // A file spending stored-diagnostic keys carries no '@main/i18n' import, so
    // its `key:` properties would otherwise escape the catalog check entirely.
    if (!content.includes('@main/i18n') && !content.includes('localizableMessage')) continue
    const rel = path.relative(mainSrcDir, file)
    const calls = collectMainTranslationKeys(api, content, file)
    for (const snippet of calls.dynamic) dynamic.add(`${snippet}…  (${rel})`)
    for (const key of calls.keys) {
      if (typeof mainBaseJson[key] !== 'string') missing.add(`${key}  (${rel})`)
    }
  }

  const errors: string[] = []
  if (dynamic.size > 0) {
    errors.push(`main 源码存在无法静态校验的非字面量 t() 调用（请改用字面量 key）：\n${[...dynamic].join('\n')}`)
  }
  if (missing.size > 0) {
    errors.push(`main 源码使用了 main catalog（src/main/i18n）中不存在的 i18n key：\n${[...missing].join('\n')}`)
  }
  if (errors.length > 0) {
    throw new Error(errors.join('\n\n'))
  }
}

/**
 * Verify that every statically known literal translation key referenced in renderer source
 * resolves to a string (or plural stem) in the renderer base catalog (`en-us.json`).
 * Catches deleted or missing keys before they surface as runtime `Missing key` errors.
 */
function checkRendererKeyCoverage(rendererBaseJson: I18N): void {
  using api = new API()
  const stems = pluralStems(rendererBaseJson)
  const hasKey = (key: string) =>
    typeof rendererBaseJson[key] === 'string' || stems.has(key) || typeof rendererBaseJson[`${key}_zero`] === 'string'
  const missing = new Set<string>()

  for (const file of collectSourceFiles(rendererSrcDir, [], rendererExcludedDirs)) {
    const content = fs.readFileSync(file, 'utf-8')
    if (
      !content.includes('useTranslation') &&
      !content.includes('i18next') &&
      !content.includes('@renderer/i18n') &&
      !content.includes('Trans') &&
      !content.includes('TFunction')
    ) {
      continue
    }
    const rel = path.relative(rendererSrcDir, file)
    for (const key of collectRendererTranslationKeys(api, content, file)) {
      if (!hasKey(key)) missing.add(`${key}  (${rel})`)
    }
  }

  if (missing.size > 0) {
    throw new Error(
      `renderer 源码使用了 renderer catalog（src/renderer/i18n/locales）中不存在的 i18n key：\n${[...missing].join('\n')}`
    )
  }
}

function checkTranslations(): void {
  const rendererBaseJson = checkCatalog(
    'renderer',
    path.join(rendererLocalesDir, baseFileName),
    listJsonFiles(rendererLocalesDir)
  )
  checkRendererKeyCoverage(rendererBaseJson)

  const mainBaseFilePath = path.join(mainI18nDir, 'locales', baseFileName)
  const mainFiles = listJsonFiles(path.join(mainI18nDir, 'locales'))
  const mainBaseJson = checkCatalog('main', mainBaseFilePath, mainFiles)

  checkMainKeyCoverage(mainBaseJson)

  checkCatalog('file-preview', path.join(filePreviewLocalesDir, baseFileName), listJsonFiles(filePreviewLocalesDir))

  const repoRoot = path.resolve(__dirname, '..')
  for (const relDir of discoverPluginLocaleDirectories(repoRoot)) {
    const absDir = path.join(repoRoot, relDir)
    const pluginName = path.basename(path.dirname(path.dirname(absDir)))
    checkCatalog(`plugin:${pluginName}`, path.join(absDir, baseFileName), listJsonFiles(absDir))
  }
}

export function main() {
  try {
    checkTranslations()
    const { checked, failures } = checkTranslationValues()
    if (failures.length > 0) {
      for (const failure of failures) console.error(`  x ${failure}`)
      throw new Error(`${failures.length} translations failed validation`)
    }
    console.log(`i18n 检查已通过（已校验 ${checked} 条翻译）`)
  } catch (e) {
    console.error(e)
    throw new Error(`检查未通过。请修复上面的 i18n 问题。`)
  }
}

main()
