import { createInterface } from 'node:readline/promises'

export class ConsoleUi {
  private readonly rl = createInterface({ input: process.stdin, output: process.stdout })

  async ask(question: string): Promise<string> {
    return (await this.rl.question(question)).trim()
  }

  async confirm(question: string, defaultValue = false): Promise<boolean> {
    const suffix = defaultValue ? ' [Y/n] ' : ' [y/N] '
    const answer = (await this.rl.question(`${question}${suffix}`)).trim().toLowerCase()
    if (!answer) return defaultValue
    return answer === 'y' || answer === 'yes'
  }

  async requireText(question: string, expected: string): Promise<boolean> {
    const answer = await this.ask(`${question}: `)
    return answer === expected
  }

  async select(question: string, options: string[]): Promise<number> {
    options.forEach((option, index) => this.write(`  ${index + 1}. ${option}`))
    const answer = await this.ask(`${question}: `)
    const index = Number(answer) - 1
    if (!Number.isInteger(index) || index < 0 || index >= options.length) return -1
    return index
  }

  write(line = ''): void {
    process.stdout.write(`${line}\n`)
  }

  error(line: string): void {
    process.stderr.write(`${line}\n`)
  }

  close(): void {
    this.rl.close()
  }
}

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY)
}

export function heading(text: string): string {
  return `\n=== ${text} ===`
}
