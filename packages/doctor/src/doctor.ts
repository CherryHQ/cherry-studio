import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { hostPlatform, parseArgs, UsageError, usageText, type DoctorArgs } from './args'
import { registryPath } from './assets'
import { createBackup } from './backup/backup'
import { cleanupSession } from './cleanup'
import { writeCrushConfig } from './crush/config'
import { downloadCrush } from './crush/download'
import { readPromptFiles, runCrush, writeAgentContext } from './crush/run'
import { readDefaultModelId, readModels, readProviders, openReadonly } from './db/sqlite'
import { messages } from './i18n'
import { canRollback, createLedger, loadLedger, saveLedger, transition, type Ledger } from './ledger'
import { loadRegistry } from './models/catalog'
import { validateCandidate, validateChain, type Attempt } from './models/check'
import { buildCandidates, candidateLabel, rankCandidates } from './models/rank'
import { locateUserData, databaseCandidates, databaseSummary, logsPath } from './paths/userData'
import { checkDataDirectory, diagnoseDatabase, diagnoseJournal, fingerprintDatabase, scanLogs } from './preflight'
import { Secrets } from './redact'
import { writeReport } from './report'
import { restoreBackup } from './rollback/restore'
import type { BackupMode, Candidate, Finding, SupportedPlatform } from './types'
import { ConsoleUi, heading, isInteractive } from './ui'
import { detectRunning, launchApp, quitRunningApp, sleep, verifyBoot } from './verify/relaunch'

interface Session {
  sessionDir: string
  secrets: Secrets
  quitApp: boolean
  repairStarted: boolean
}

function sessionDirectory(args: DoctorArgs): string {
  if (args.workDir) return args.workDir
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(homedir(), '.cherrystudio', 'doctor', stamp)
}

function printFindings(ui: ConsoleUi, findings: Finding[]): void {
  for (const finding of findings) {
    ui.write(`  [${finding.severity}] ${finding.category}: ${finding.summary}`)
  }
}

function describeBackupMode(locale: 'en' | 'zh', mode: BackupMode): string {
  if (locale === 'zh') {
    return mode === 'full' ? '完整备份' : mode === 'db' ? '数据库、启动配置与近期日志' : '仅数据库快照'
  }
  return mode === 'full'
    ? 'full (Data, Runtime, logs, boot config)'
    : mode === 'db'
      ? 'database, boot config, recent logs'
      : 'database snapshot only'
}

async function prepareCrushBinary(session: Session, ui: ConsoleUi, text: ReturnType<typeof messages>): Promise<string> {
  const override = process.env.CHERRY_DOCTOR_CRUSH_BIN
  if (override && existsSync(override)) return override
  ui.write(text.downloadingCrush)
  return downloadCrush({
    targetDir: join(session.sessionDir, 'downloads'),
    log: (message) => ui.write(`  ${message}`)
  })
}

async function chooseFrom(ui: ConsoleUi, question: string, options: string[]): Promise<number> {
  if (options.length === 1) return 0
  return ui.select(question, options)
}

async function offerPendingRollback(ui: ConsoleUi, session: Session, locale: 'en' | 'zh'): Promise<boolean> {
  const ledger = loadLedger(session.sessionDir)
  if (!canRollback(ledger) || !ledger?.backupPath) return false
  const question =
    locale === 'zh'
      ? '上一次修复未完成，是否先从备份回滚？'
      : 'A previous repair did not finish. Roll back from its backup now?'
  if (!(await ui.confirm(question, true))) return false
  const result = await restoreBackup({
    archivePath: ledger.backupPath,
    userData: ledger.userDataPath,
    dbPath: ledger.dbPath,
    bootConfigPath: join(homedir(), '.cherrystudio', 'boot-config.json'),
    workDir: session.sessionDir,
    quarantined: false
  })
  saveLedger(transition(ledger, 'rolled_back', { error: 'rolled back before a new repair' }))
  ui.write(`${locale === 'zh' ? '回滚完成' : 'Rollback complete'}: ${result.location}`)
  return true
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(usageText())
    return 0
  }

  const messagesForLocale = messages(args.locale)
  if (!isInteractive()) {
    process.stderr.write(`${messagesForLocale.ttyRequired}\n`)
    return 1
  }

  const ui = new ConsoleUi()
  const platform = hostPlatform()
  const session: Session = {
    sessionDir: sessionDirectory(args),
    secrets: new Secrets(),
    quitApp: false,
    repairStarted: false
  }
  mkdirSync(session.sessionDir, { recursive: true, mode: 0o700 })
  ui.write(heading(messagesForLocale.title))
  ui.write(messagesForLocale.intro)

  try {
    if (await offerPendingRollback(ui, session, args.locale)) return 0
    const code = await runRepair({ ui, args, platform, session })
    if (code !== 0) restoreAppIfNeeded(session, platform)
    return code
  } catch (error) {
    restoreAppIfNeeded(session, platform)
    if (error instanceof UsageError) {
      ui.error(error.message)
      ui.error(usageText())
      return 2
    }
    ui.error(error instanceof Error ? error.message : String(error))
    return 1
  } finally {
    ui.close()
  }
}

async function runRepair(input: {
  ui: ConsoleUi
  args: DoctorArgs
  platform: SupportedPlatform
  session: Session
}): Promise<number> {
  const { ui, args, platform, session } = input
  const text = messages(args.locale)
  const actions: string[] = []
  let ledger: Ledger | null = null
  let candidate: Candidate | null = null
  let backup: Awaited<ReturnType<typeof createBackup>> | null = null
  let findings: Finding[] = []
  let dbPath = ''
  let userData = ''

  const rollback = async (reason: string): Promise<boolean> => {
    if (!ledger || !canRollback(ledger) || !ledger.backupPath) {
      ui.error(text.nothingChanged)
      return false
    }
    ui.write(heading(text.rollingBack))
    const currentFingerprint = fingerprintDatabase(ledger.dbPath)
    const changed =
      Boolean(ledger.fingerprint && currentFingerprint) &&
      (ledger.fingerprint!.size !== currentFingerprint!.size ||
        ledger.fingerprint!.mtimeMs !== currentFingerprint!.mtimeMs ||
        ledger.fingerprint!.headSha256 !== currentFingerprint!.headSha256)
    const result = await restoreBackup({
      archivePath: ledger.backupPath,
      userData: ledger.userDataPath,
      dbPath: ledger.dbPath,
      bootConfigPath: join(homedir(), '.cherrystudio', 'boot-config.json'),
      workDir: session.sessionDir,
      quarantined: changed
    })
    ledger = transition(ledger, 'failed', { error: reason })
    saveLedger(ledger)
    ledger = transition(ledger, 'rolled_back', { error: reason })
    saveLedger(ledger)
    relaunchQuietly(platform)
    ui.write(`${text.rollbackDone}: ${result.location}`)
    if (result.mode === 'quarantined') ui.write(text.rollbackQuarantined)
    const report = writeReport(
      session.sessionDir,
      {
        userData,
        dbPath,
        findings,
        candidate,
        attempts: [],
        backup,
        actions: [...actions, `Rolled back: ${reason}`, `Restore location: ${result.location}`],
        outcome: 'rollback',
        rollbackLocation: result.location
      },
      session.secrets
    )
    ui.write(`${text.report}: ${report}`)
    return true
  }

  ui.write(heading(text.locating))
  const located = locateUserData({
    platform,
    env: process.env,
    executable: args.executable,
    override: args.userData
  })
  const existing = located.candidates.filter((entry) => existsSync(entry.path))
  if (existing.length === 0) {
    ui.error(text.noUserData)
    for (const entry of located.candidates) ui.write(`  ${entry.path} (${entry.source})`)
    return 1
  }
  let selected = existing[0]
  if (existing.length > 1) {
    ui.write(text.multipleUserData)
    const index = await chooseFrom(
      ui,
      text.chooseUserData,
      existing.map((entry) => `${entry.path} (${entry.source})`)
    )
    if (index < 0) {
      ui.error(text.invalidChoice)
      return 1
    }
    selected = existing[index]
  }
  userData = selected.path
  ui.write(`  ${userData} (${selected.source})`)

  const candidates = databaseCandidates(userData)
  if (candidates.length === 0) {
    ui.error(text.noDatabase)
    return 1
  }
  if (candidates.length > 1) {
    ui.write(text.multipleDatabases)
    for (const path of candidates) ui.write(`  ${databaseSummary(path) ?? path}`)
    const index = await chooseFrom(
      ui,
      text.chooseUserData,
      candidates.map((path) => databaseSummary(path) ?? path)
    )
    if (index < 0) {
      ui.error(text.invalidChoice)
      return 1
    }
    dbPath = candidates[index]
  } else {
    dbPath = candidates[0]
  }

  if (detectRunning(platform)) {
    ui.write(text.runningInstance)
    if (!(await ui.confirm(text.quitAndContinue, true))) return 1
    quitRunningApp(platform)
    await sleep(2000)
    if (detectRunning(platform)) {
      ui.error(text.runningInstance)
      return 1
    }
    session.quitApp = true
  }

  const logDir = logsPath({ platform, userData })
  findings = [
    ...diagnoseDatabase(dbPath),
    ...diagnoseJournal(userData),
    ...scanLogs(logDir),
    ...checkDataDirectory(userData)
  ]
  if (findings.length === 0) {
    findings.push({ category: 'no-issues', severity: 'info', summary: text.noIssues })
  }
  ui.write(heading(text.findings))
  printFindings(ui, findings)

  const fingerprint = fingerprintDatabase(dbPath)
  ledger = createLedger({
    sessionDir: session.sessionDir,
    userDataPath: userData,
    dbPath,
    backupMode: args.backupMode,
    fingerprint: fingerprint ?? undefined
  })
  saveLedger(ledger)

  const registry = loadRegistry(registryPath() ?? '')
  const db = openReadonly(dbPath)
  let ranked: Candidate[] = []
  try {
    const providers = readProviders(db)
    for (const provider of providers) {
      for (const entry of provider.apiKeys ?? []) session.secrets.add(entry.key)
    }
    const models = readModels(db)
    const defaults = readDefaultModelId(db)
    ranked = rankCandidates(buildCandidates(providers, models, { registry }), defaults)
  } finally {
    db.close()
  }

  if (ranked.length === 0) {
    ui.error(text.noProviders)
    return 1
  }
  for (const entry of ranked) session.secrets.add(entry.apiKey)

  const attempts: Attempt[] = []
  const picked = await chooseCandidate({ ui, args, ranked, attempts })
  if (!picked) {
    ui.error(text.validationFailed)
    for (const attempt of attempts) ui.write(`  ${attempt.label}: ${attempt.reason ?? 'failed'}`)
    return 1
  }
  candidate = picked
  for (const attempt of attempts) {
    ui.write(`  ${attempt.label}: ${attempt.ok ? 'ok' : `failed (${attempt.reason ?? ''})`}`)
  }

  ui.write(heading(text.backupTitle))
  ui.write(`${text.backupProgress} (${describeBackupMode(args.locale, args.backupMode)})`)
  backup = await createBackup({
    userData,
    dbPath,
    logsDir: logDir,
    bootConfigPath: join(homedir(), '.cherrystudio', 'boot-config.json'),
    mode: args.backupMode,
    backupDir: join(session.sessionDir, 'backup')
  })
  ledger = transition(ledger, 'backup', {
    backupPath: backup.path,
    backupSha256: backup.sha256,
    backupMode: backup.mode
  })
  saveLedger(ledger)
  ui.write(`  ${text.backupDone}: ${backup.path} (${(backup.sha256 ?? '').slice(0, 12)}...)`)

  await acknowledgeRisk({ ui, args, backup, userData, dbPath, text })

  const sandboxDir = join(session.sessionDir, 'sandbox')
  const configDir = join(session.sessionDir, 'crush-config')
  mkdirSync(sandboxDir, { recursive: true, mode: 0o700 })
  writeCrushConfig(configDir, candidate)
  const contextFile = join(sandboxDir, 'doctor-context.json')
  writeAgentContext(contextFile, {
    userData,
    database: dbPath,
    logsDir: logDir,
    backupArchive: backup.path,
    backupMode: backup.mode,
    model: `${candidate.providerId}::${candidate.modelId}`,
    findings
  })

  let crushBinary: string
  try {
    crushBinary = await prepareCrushBinary(session, ui, text)
  } catch (error) {
    ui.error(`${text.crushDownloadFailed}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  ledger = transition(ledger, 'running', {
    appliedAt: new Date().toISOString(),
    model: { providerId: candidate.providerId, modelId: candidate.modelId }
  })
  saveLedger(ledger)

  ui.write(heading(text.repairing))
  actions.push(`Started Crush repair with ${candidate.providerId}::${candidate.modelId}`)
  session.repairStarted = true
  let exitCode: number
  try {
    exitCode = await runCrush({
      crushBinary,
      userData,
      sandboxDir,
      configDir,
      promptFiles: readPromptFiles(),
      contextFile
    })
  } catch (error) {
    exitCode = 1
    actions.push(`Crush failed to start: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
  ui.write(`${text.repairExit}: ${exitCode}`)
  actions.push(`Crush exit code: ${exitCode}`)

  let verifyOk = exitCode === 0
  let verifyDetail = ''
  if (verifyOk && !args.skipRelaunch) {
    ui.write(heading(text.verifying))
    const baseline = new Set(scanLogs(logDir).map((finding) => finding.evidence ?? ''))
    const result = await verifyBoot(platform, {
      seconds: Number(process.env.CHERRY_DOCTOR_VERIFY_SECONDS ?? 20),
      logCheck: () => scanLogs(logDir).some((finding) => !baseline.has(finding.evidence ?? ''))
    })
    verifyOk = result.ok
    verifyDetail = result.detail
    actions.push(`Boot verification: ${result.detail}`)
  }

  if (!verifyOk) {
    ui.error(text.bootFailed)
    if (verifyDetail) ui.error(verifyDetail)
    await rollback(verifyDetail || `Crush exit code ${exitCode}`)
    return 1
  }

  ledger = transition(ledger, 'succeeded')
  saveLedger(ledger)
  ui.write(heading(text.repairSucceeded))
  actions.push('Repair verified')

  const report = writeReport(
    session.sessionDir,
    {
      userData,
      dbPath,
      findings,
      candidate,
      attempts,
      backup,
      actions,
      outcome: 'succeeded'
    },
    session.secrets
  )
  ui.write(`${text.report}: ${report}`)

  if (await ui.confirm(text.cleanup, false)) {
    const keepBackup = args.keepBackup || (await ui.confirm(text.keepBackup, true))
    const removed = cleanupSession({
      sessionDir: session.sessionDir,
      keepBackup,
      backupPath: backup.path
    })
    ui.write(removed.length ? `${text.removed}: ${removed.join(', ')}` : text.nothingToRemove)
  }
  return 0
}

async function chooseCandidate(input: {
  ui: ConsoleUi
  args: DoctorArgs
  ranked: Candidate[]
  attempts: Attempt[]
}): Promise<Candidate | null> {
  const { ui, args, ranked, attempts } = input
  const text = messages(args.locale)

  if (args.modelId) {
    const found = ranked.find(
      (entry) => args.modelId === `${entry.providerId}::${entry.modelId}` || args.modelId === entry.modelId
    )
    if (!found) return null
    const attempt = await validateCandidate(found)
    attempts.push(attempt)
    return attempt.ok ? found : null
  }

  if (args.model === 'auto') {
    const recommended = ranked[0]
    ui.write(`${text.recommended}: ${candidateLabel(recommended)}`)
    ui.write(text.costNotice)
    if (!args.yes && !(await ui.confirm(`${text.chooseModel}?`, true))) return null
    const result = await validateChain(ranked, { attempts: 3 })
    attempts.push(...result.attempts)
    return result.candidate
  }

  ui.write(text.candidates)
  const remaining = [...ranked]
  while (remaining.length > 0) {
    const index = await ui.select(
      text.manualChoice,
      remaining.map((entry) => candidateLabel(entry))
    )
    if (index < 0) {
      ui.write(text.invalidChoice)
      continue
    }
    const choice = remaining[index]
    const attempt = await validateCandidate(choice)
    attempts.push(attempt)
    ui.write(`${attempt.label}: ${attempt.ok ? 'ok' : `failed (${attempt.reason ?? ''})`}`)
    if (attempt.ok) return choice
    remaining.splice(index, 1)
  }
  return null
}

async function acknowledgeRisk(input: {
  ui: ConsoleUi
  args: DoctorArgs
  backup: { path: string; mode: BackupMode }
  userData: string
  dbPath: string
  text: ReturnType<typeof messages>
}): Promise<void> {
  const { ui, args, backup, userData, dbPath, text } = input
  ui.write(heading(text.riskTitle))
  ui.write(text.riskBody)
  ui.write('')
  ui.write(`  ${text.backupDone}: ${backup.path} (${backup.mode})`)
  ui.write(`  ${text.riskUserData}: ${userData}`)
  ui.write(`  ${text.riskDatabase}: ${dbPath}`)
  ui.write(`  ${text.riskAgentPermission}`)

  if (args.backupMode !== 'full') {
    const expected = args.locale === 'zh' ? '我已知晓' : 'I understand'
    if (!(await ui.requireText(text.reducedBackupWarning, expected))) {
      throw new Error(text.cancelled)
    }
  }

  const expected = args.locale === 'zh' ? '我已知晓' : 'I understand'
  if (!(await ui.requireText(text.confirmRisk, expected))) {
    throw new Error(text.cancelled)
  }
}

function relaunchQuietly(platform: SupportedPlatform): void {
  try {
    launchApp(platform)
  } catch {
    // The user can start the app manually after a rollback.
  }
}

function restoreAppIfNeeded(session: Session, platform: SupportedPlatform): void {
  if (!session.quitApp || session.repairStarted) return
  if (!detectRunning(platform)) relaunchQuietly(platform)
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
    process.exitCode = 1
  })
