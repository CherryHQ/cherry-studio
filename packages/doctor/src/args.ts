import type { BackupMode, ModelChoice, SupportedPlatform } from './types'

export interface DoctorArgs {
  userData?: string
  executable?: string
  backupMode: BackupMode
  model: ModelChoice
  modelId?: string
  yes: boolean
  locale: 'en' | 'zh'
  workDir?: string
  skipRelaunch: boolean
  keepBackup: boolean
  help: boolean
}

const USAGE = `Cherry Studio Doctor

Usage: doctor [options]

Options:
  --user-data <path>   Use this user data directory instead of auto-detection
  --executable <path>  Cherry Studio executable path used for boot-config lookup
  --backup <mode>      full | db | minimal (default: full)
  --model <choice>     auto | manual | provider::model (default: auto)
  --yes                Skip prompts that are informational only
  --locale <lang>      en | zh (default: system)
  --work-dir <path>    Store ledger, backups, and reports here
  --skip-relaunch      Do not start Cherry Studio during verification
  --keep-backup        Never delete the backup during cleanup
  --help               Show this help
`

export class UsageError extends Error {}

export function usageText(): string {
  return USAGE
}

export function defaultLocale(env: NodeJS.ProcessEnv): 'en' | 'zh' {
  const value = (env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase()
  return value.startsWith('zh') ? 'zh' : 'en'
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): DoctorArgs {
  const args: DoctorArgs = {
    backupMode: 'full',
    model: 'auto',
    yes: false,
    locale: defaultLocale(env),
    skipRelaunch: false,
    keepBackup: false,
    help: false
  }

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const next = () => {
      const value = argv[++index]
      if (value === undefined) throw new UsageError(`Missing value for ${arg}`)
      return value
    }
    switch (arg) {
      case '--user-data':
        args.userData = next()
        break
      case '--executable':
        args.executable = next()
        break
      case '--backup': {
        const mode = next()
        if (mode !== 'full' && mode !== 'db' && mode !== 'minimal') {
          throw new UsageError(`Unknown backup mode: ${mode}`)
        }
        args.backupMode = mode
        break
      }
      case '--model': {
        const choice = next()
        if (choice === 'auto' || choice === 'manual') {
          args.model = choice
        } else if (choice.includes('::')) {
          args.model = 'manual'
          args.modelId = choice
        } else {
          throw new UsageError(`Unknown model choice: ${choice}`)
        }
        break
      }
      case '--locale': {
        const locale = next()
        if (locale !== 'en' && locale !== 'zh') throw new UsageError(`Unknown locale: ${locale}`)
        args.locale = locale
        break
      }
      case '--work-dir':
        args.workDir = next()
        break
      case '--yes':
        args.yes = true
        break
      case '--skip-relaunch':
        args.skipRelaunch = true
        break
      case '--keep-backup':
        args.keepBackup = true
        break
      case '--help':
      case '-h':
        args.help = true
        break
      default:
        throw new UsageError(`Unknown option: ${arg}`)
    }
  }

  return args
}

export function hostPlatform(platform: NodeJS.Platform = process.platform): SupportedPlatform {
  if (platform === 'darwin' || platform === 'linux' || platform === 'win32') return platform
  throw new UsageError(`Unsupported platform: ${platform}`)
}
