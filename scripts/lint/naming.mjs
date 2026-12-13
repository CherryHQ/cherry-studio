import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = fileURLToPath(new URL('../..', import.meta.url))

const isKebabName = (s) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s)
const isCamelName = (s) => /^[a-z][a-zA-Z0-9]*$/.test(s)
const isPascalName = (s) => /^[A-Z][a-zA-Z0-9]*$/.test(s)
const isRouteToken = (s) => s.startsWith('$') || s.startsWith('_') // $appId, $, __root, _pathless
const isModuleFileStem = (s) => {
  const b = s.replace(/^_+/, '') // _columnHelpers.ts: leading-underscore shared construct (§3.2)
  return isCamelName(b) || isPascalName(b)
}
const NAMING_EXEMPT_DIRS = new Set(['__tests__', '__mocks__', '__snapshots__'])
// First matching prefix wins; unmanaged zones bail before the generic renderer/src zones.
const NAMING_ZONES = [
  {
    prefix: 'packages/ui/',
    root: 2,
    label: 'packages/ui',
    dir: isKebabName,
    dirExpect: 'kebab-case',
    file: isKebabName,
    fileExpect: 'kebab-case'
  },
  {
    prefix: 'src/renderer/routes/',
    root: 3,
    label: 'routes',
    dir: (s) => isKebabName(s) || isRouteToken(s),
    dirExpect: 'kebab-case',
    file: (s) => isKebabName(s) || isRouteToken(s),
    fileExpect: 'kebab-case'
  },
  { prefix: 'src/renderer/assets/', unmanaged: true },
  {
    prefix: 'src/renderer/',
    root: 2,
    label: 'src/renderer',
    dir: (s) => isCamelName(s) || isPascalName(s),
    dirExpect: 'camelCase (module) or PascalCase (component)',
    file: isModuleFileStem,
    fileExpect: 'camelCase or PascalCase'
  },
  {
    prefix: 'src/main/',
    root: 2,
    label: 'src/main',
    dir: isCamelName,
    dirExpect: 'camelCase',
    file: isModuleFileStem,
    fileExpect: 'camelCase or PascalCase'
  },
  {
    prefix: 'src/shared/',
    root: 2,
    label: 'src/shared',
    dir: isCamelName,
    dirExpect: 'camelCase',
    file: isModuleFileStem,
    fileExpect: 'camelCase or PascalCase'
  },
  {
    prefix: 'src/preload/',
    root: 2,
    label: 'src/preload',
    dir: isCamelName,
    dirExpect: 'camelCase',
    file: isModuleFileStem,
    fileExpect: 'camelCase or PascalCase'
  }
]
const namingReportedDirs = new Set()

export const overrides = [
  {
    files: ['src/**/*.{ts,tsx}', 'packages/ui/**/*.{ts,tsx}'],
    rules: {
      'naming/path-case': 'error'
    }
  }
]

export default {
  meta: { name: 'naming' },
  rules: {
    'path-case': {
      meta: { type: 'problem', schema: [] },
      create(ctx) {
        const abs = ctx.filename ?? ctx.getFilename()
        const rel = path.relative(ROOT_DIR, abs).split(path.sep).join('/')
        const zone = NAMING_ZONES.find((z) => rel.startsWith(z.prefix))
        if (!zone || zone.unmanaged) return {}
        return {
          Program(node) {
            const parts = rel.split('/')
            const fileName = parts[parts.length - 1]
            const dirSegs = parts.slice(zone.root, parts.length - 1)
            for (let i = 0; i < dirSegs.length; i++) {
              const seg = dirSegs[i]
              if (seg.startsWith('.') || NAMING_EXEMPT_DIRS.has(seg) || zone.dir(seg)) continue // dotdirs (.storybook, .github) are tool conventions
              const dirRel = parts.slice(0, zone.root + i + 1).join('/')
              if (namingReportedDirs.has(dirRel)) continue
              namingReportedDirs.add(dirRel)
              ctx.report({
                node,
                message: `Directory \`${dirRel}\`: segment \`${seg}\` must be ${zone.dirExpect} under ${zone.label} (naming-conventions.md §4).`
              })
            }
            if (/^index\.tsx?$/.test(fileName) || fileName.endsWith('.d.ts')) return // index.* owned by barrel/*; *.d.ts by §3.5
            const stem = fileName.split('.')[0]
            if (!stem || zone.file(stem)) return
            ctx.report({
              node,
              message: `File \`${fileName}\`: name \`${stem}\` must be ${zone.fileExpect} under ${zone.label} (naming-conventions.md §3).`
            })
          }
        }
      }
    }
  }
}
