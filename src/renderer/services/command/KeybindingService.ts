import type { ContextExpr, ContextReader } from '@shared/types/command'
import { evaluateContextExpr, parseContextExpr, shortcutBindingMatches } from '@shared/utils/command'
import { isValidShortcut, normalizeShortcutBinding, type ShortcutBinding } from '@shared/utils/shortcut'

interface Rule {
  command: string
  binding: ShortcutBinding
  when?: ContextExpr
}

export class KeybindingService {
  private readonly rules = new Set<Rule>()
  register({ command, key, when }: { command: string; key: string; when?: string }) {
    const tokens = key.split('+').map((value) => value.trim())
    const binding = normalizeShortcutBinding(tokens)
    if (!command.startsWith('plugin.') || tokens.length !== binding.length || !isValidShortcut(binding))
      throw new Error(`Invalid binding for ${command}`)
    const rule = { command, binding, when: when ? parseContextExpr(when) : undefined }
    this.rules.add(rule)
    return () => {
      this.rules.delete(rule)
    }
  }
  resolve(binding: ShortcutBinding, context: ContextReader, available: (id: string) => boolean) {
    for (const rule of this.rules) {
      if (
        shortcutBindingMatches(binding, rule.binding) &&
        evaluateContextExpr(rule.when, context) &&
        available(rule.command)
      )
        return rule.command
    }
    return undefined
  }
}
export const keybindingService = new KeybindingService()
