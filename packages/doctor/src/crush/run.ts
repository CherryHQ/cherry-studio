import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { crushAssetsDir, packageRoot } from '../assets'
import type { Candidate } from '../types'

export interface CrushRunOptions {
  crushBinary: string
  userData: string
  sandboxDir: string
  configDir: string
  promptFiles: string[]
  contextFile: string
}

export function resolveCrushBinary(override?: string): string {
  const names = process.platform === 'win32' ? ['crush.exe'] : ['crush-bin', 'crush']
  const candidates = [
    override,
    process.env.CHERRY_DOCTOR_CRUSH_BIN,
    ...names.map((name) => join(packageRoot(), name))
  ].filter((value): value is string => Boolean(value))
  const found = candidates.find((path) => existsSync(path))
  if (!found) {
    throw new Error(
      'Crush binary not found. Re-download the doctor with the official entrypoint, or set CHERRY_DOCTOR_CRUSH_BIN.'
    )
  }
  return found
}

export function readPromptFiles(): string[] {
  const root = crushAssetsDir()
  return [join(root, 'AGENTS.md'), join(root, 'skills', 'cherry-doctor', 'SKILL.md')]
}

export function writeAgentContext(path: string, context: Record<string, unknown>): void {
  writeFileSync(path, JSON.stringify(context, null, 2), { mode: 0o600 })
}

export function runCrush(options: CrushRunOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    const prompts = options.promptFiles.map((file) => readFileSync(file, 'utf8'))
    const args = [
      'run',
      '--cwd',
      options.userData,
      '-D',
      options.sandboxDir,
      '-y',
      '-y',
      ...prompts.flatMap((prompt) => ['--prompt', prompt]),
      '--prompt',
      `The diagnosis context is in ${options.contextFile}. Follow the cherry-doctor skill.`
    ]
    const child = spawn(options.crushBinary, args, {
      stdio: 'inherit',
      env: {
        ...process.env,
        CRUSH_GLOBAL_CONFIG: options.configDir,
        CRUSH_SKILLS_DIR: join(crushAssetsDir(), 'skills'),
        CRUSH_DISABLE_PROVIDER_AUTO_UPDATE: '1',
        CRUSH_DISABLE_METRICS: '1',
        DO_NOT_TRACK: '1'
      }
    })
    child.once('error', reject)
    child.once('close', (code) => resolve(code ?? 1))
  })
}

export function describeCandidate(candidate: Candidate): string {
  return `${candidate.providerId}::${candidate.modelId}`
}
