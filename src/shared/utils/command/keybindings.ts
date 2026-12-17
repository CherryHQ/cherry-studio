import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import type { PreferenceShortcutType } from '@shared/data/preference/preferenceTypes'
import type {
  CommandScope,
  ContextReader,
  PlatformDefaultBinding,
  RegisteredKeybindingRule,
  SupportedPlatform
} from '@shared/types/command'
import { canonicalTriggerToken, normalizeShortcutBinding, type ShortcutBinding } from '@shared/utils/shortcut'

import { canContextExprsOverlap, evaluateContextExpr } from './contextExpr'
import { type CommandId, findKeybindingRule, REGISTERED_KEYBINDINGS } from './definitions'

export interface ResolveCommandKeybindingOptions {
  command: CommandId
  preference?: PreferenceShortcutType | null
  context: ContextReader
  platform?: SupportedPlatform
}

export interface ResolvedCommandKeybinding {
  command: CommandId
  binding: ShortcutBinding
  enabled: boolean
  accelerator?: string
  additionalBindings: readonly ShortcutBinding[]
}

export interface ResolvedCommandShortcutPreference {
  binding: ShortcutBinding
  enabled: boolean
}

export interface ResolveCommandByKeybindingOptions {
  binding: ShortcutBinding
  preferences?: Partial<Record<CommandId, PreferenceShortcutType | null | undefined>>
  context: ContextReader
  platform?: SupportedPlatform
  scope?: CommandScope
  canExecuteCommand?: (command: CommandId) => boolean
}

export type KeybindingTriggerSource = 'primary' | 'additional'

export interface KeybindingConflict {
  command: CommandId
  conflictingCommand: CommandId
  binding: ShortcutBinding
  conflictingBinding: ShortcutBinding
  trigger: KeybindingTriggerSource
  conflictingTrigger: KeybindingTriggerSource
}

export interface FindKeybindingConflictsOptions {
  command: CommandId
  preference: PreferenceShortcutType
  preferences?: Partial<Record<CommandId, PreferenceShortcutType | null | undefined>>
  platform?: SupportedPlatform
  rules?: readonly RegisteredKeybindingRule<CommandId>[]
}

export const isPlatformSupported = (
  rule: Pick<RegisteredKeybindingRule, 'supportedPlatforms'>,
  platform?: SupportedPlatform
): boolean => {
  if (!rule.supportedPlatforms?.length || !platform) {
    return true
  }
  return rule.supportedPlatforms.includes(platform)
}

const isScopeSupported = (rule: Pick<RegisteredKeybindingRule, 'scope'>, scope?: CommandScope): boolean => {
  if (!scope) {
    return true
  }
  return rule.scope === scope || rule.scope === 'both'
}

const platformsOverlap = (
  left?: readonly SupportedPlatform[],
  right?: readonly SupportedPlatform[],
  platform?: SupportedPlatform
): boolean => {
  if (platform) {
    const leftSupportsPlatform = !left?.length || left.includes(platform)
    const rightSupportsPlatform = !right?.length || right.includes(platform)
    return leftSupportsPlatform && rightSupportsPlatform
  }

  if (!left?.length || !right?.length) {
    return true
  }

  return left.some((item) => right.includes(item))
}

// Keypad Enter and main Return are one trigger: a binding recorded from either
// key must fire commands bound to the other spelling.
export const shortcutBindingMatches = (left: ShortcutBinding, right: ShortcutBinding): boolean => {
  if (left.length !== right.length) {
    return false
  }

  const leftTokens = new Set(left.map(canonicalTriggerToken))
  if (leftTokens.size !== right.length) {
    return false
  }

  return right.every((token) => leftTokens.has(canonicalTriggerToken(token)))
}

const getTriggerBindings = (
  binding: ShortcutBinding,
  additionalBindings: readonly ShortcutBinding[] = []
): { binding: ShortcutBinding; trigger: KeybindingTriggerSource }[] => [
  { binding, trigger: 'primary' },
  ...additionalBindings.map((additionalBinding) => ({ binding: additionalBinding, trigger: 'additional' as const }))
]

export const getCommandAccelerator = (binding: ShortcutBinding): string | undefined => {
  if (!binding.length) {
    return undefined
  }
  // Electron has no keypad-Enter accelerator; register the canonical spelling.
  return binding.map(canonicalTriggerToken).join('+')
}

const isPlatformBindingMap = (
  defaultBinding: PlatformDefaultBinding
): defaultBinding is { default: ShortcutBinding } & Partial<Record<SupportedPlatform, ShortcutBinding>> =>
  !Array.isArray(defaultBinding)

const getRuleBaseBinding = (defaultBinding: PlatformDefaultBinding): ShortcutBinding =>
  isPlatformBindingMap(defaultBinding) ? defaultBinding.default : defaultBinding

const getRulePlatformBinding = (
  defaultBinding: PlatformDefaultBinding,
  platform?: SupportedPlatform
): ShortcutBinding | undefined => {
  if (!platform || !isPlatformBindingMap(defaultBinding)) {
    return undefined
  }

  const binding = defaultBinding[platform]
  return binding ? normalizeShortcutBinding(binding) : undefined
}

/** The platform-agnostic default: schema value first, rule base binding otherwise. */
const getSharedDefaultBinding = (rule: RegisteredKeybindingRule): ShortcutBinding => {
  const fallback = DefaultPreferences.default[rule.preferenceKey]
  return fallback?.binding?.length
    ? normalizeShortcutBinding(fallback.binding)
    : getRuleBaseBinding(rule.defaultBinding)
}

const getDefaultShortcutPreferenceForRule = (
  rule: RegisteredKeybindingRule,
  platform?: SupportedPlatform
): ResolvedCommandShortcutPreference => {
  const fallback = DefaultPreferences.default[rule.preferenceKey]
  const platformBinding = getRulePlatformBinding(rule.defaultBinding, platform)

  return {
    binding: platformBinding ?? getSharedDefaultBinding(rule),
    enabled: typeof fallback?.enabled === 'boolean' ? fallback.enabled : true
  }
}

/**
 * Stored binding to honour, or undefined to fall back to the default. `usePreference`
 * hydrates unset keys with the platform-agnostic schema default, so a stored binding
 * equal to it is not a user choice and must still yield to the platform override.
 */
const resolvePreferredBinding = (
  rule: RegisteredKeybindingRule,
  preference: PreferenceShortcutType | null | undefined,
  platform?: SupportedPlatform
): ShortcutBinding | undefined => {
  if (preference == null) {
    return undefined
  }
  if (!preference.binding?.length) {
    return []
  }

  const binding = normalizeShortcutBinding(preference.binding)
  const platformBinding = getRulePlatformBinding(rule.defaultBinding, platform)
  if (platformBinding && shortcutBindingMatches(binding, getSharedDefaultBinding(rule))) {
    return platformBinding
  }
  return binding
}

export const getCommandDefaultShortcutPreference = (
  command: CommandId,
  platform?: SupportedPlatform
): ResolvedCommandShortcutPreference | undefined => {
  const rule = findKeybindingRule(command)
  if (!rule) {
    return undefined
  }
  return getDefaultShortcutPreferenceForRule(rule, platform)
}

export const resolveCommandShortcutPreference = (
  command: CommandId,
  preference?: PreferenceShortcutType | null,
  platform?: SupportedPlatform
): ResolvedCommandShortcutPreference | undefined => {
  const rule = findKeybindingRule(command)
  return rule && resolveRulePreference(rule, preference, platform)
}

const resolveRulePreference = (
  rule: RegisteredKeybindingRule,
  preference?: PreferenceShortcutType | null,
  platform?: SupportedPlatform
): ResolvedCommandShortcutPreference => {
  const fallback = getDefaultShortcutPreferenceForRule(rule, platform)

  return {
    binding: resolvePreferredBinding(rule, preference, platform) ?? fallback.binding,
    enabled: typeof preference?.enabled === 'boolean' ? preference.enabled : fallback.enabled
  }
}

export const resolveCommandKeybinding = ({
  command,
  preference,
  context,
  platform
}: ResolveCommandKeybindingOptions): ResolvedCommandKeybinding | undefined => {
  const rule = findKeybindingRule(command)
  if (!rule || !isPlatformSupported(rule, platform) || !evaluateContextExpr(rule.when, context)) {
    return undefined
  }

  const shortcutPreference = resolveRulePreference(rule, preference, platform)
  return {
    command,
    binding: shortcutPreference.binding,
    enabled: shortcutPreference.enabled,
    accelerator: shortcutPreference.enabled ? getCommandAccelerator(shortcutPreference.binding) : undefined,
    additionalBindings: rule.additionalBindings ?? []
  }
}

const yieldsSharedDefaultTo = (
  rule: RegisteredKeybindingRule<CommandId>,
  target: RegisteredKeybindingRule<CommandId>,
  binding: ShortcutBinding,
  platform?: SupportedPlatform
): boolean =>
  rule.scope === 'renderer' &&
  target.scope === 'renderer' &&
  rule.yieldSharedDefaultTo === target.command &&
  shortcutBindingMatches(binding, getDefaultShortcutPreferenceForRule(rule, platform).binding) &&
  shortcutBindingMatches(binding, getDefaultShortcutPreferenceForRule(target, platform).binding)

export type KeybindingCandidate =
  | RegisteredKeybindingRule<CommandId>
  | (Pick<RegisteredKeybindingRule, 'command' | 'when'> & { scope: 'renderer'; binding: ShortcutBinding })

/** Registration order breaks ties except declared shared defaults. Check triggers before handlers. */
export function resolveKeybinding<Rule extends KeybindingCandidate, T>(
  rules: Iterable<Rule>,
  { binding, preferences, context, platform, scope }: Omit<ResolveCommandByKeybindingOptions, 'canExecuteCommand'>,
  select: (rule: Rule) => T | undefined
): T | undefined {
  if (!binding.length) return undefined
  const matchTrigger = (rule: Rule): KeybindingTriggerSource | undefined => {
    if (!isScopeSupported(rule, scope)) return undefined
    if ('preferenceKey' in rule && !isPlatformSupported(rule, platform)) return undefined
    const resolved =
      'preferenceKey' in rule
        ? resolveRulePreference(rule, preferences?.[rule.command], platform)
        : { binding: rule.binding, enabled: true }
    if (!resolved.enabled || !resolved.binding.length) return undefined
    const primary = shortcutBindingMatches(binding, resolved.binding)
    const additional = 'additionalBindings' in rule ? rule.additionalBindings : undefined
    if (!primary && !additional?.some((other) => shortcutBindingMatches(binding, other))) return undefined
    if (!evaluateContextExpr(rule.when, context)) return undefined
    return primary ? 'primary' : 'additional'
  }

  const candidates: readonly Rule[] = Array.isArray(rules) ? rules : Array.from(rules)
  for (const [index, rule] of candidates.entries()) {
    const trigger = matchTrigger(rule)
    if (!trigger) continue
    const match = select(rule)
    if (match === undefined) continue

    if (trigger === 'primary' && 'preferenceKey' in rule && rule.yieldSharedDefaultTo) {
      const preferred = candidates.find(
        (candidate, otherIndex) =>
          otherIndex > index &&
          'preferenceKey' in candidate &&
          yieldsSharedDefaultTo(rule, candidate, binding, platform) &&
          matchTrigger(candidate) === 'primary'
      )
      if (preferred) {
        const preferredMatch = select(preferred)
        if (preferredMatch !== undefined) return preferredMatch
      }
    }
    return match
  }
  return undefined
}

export const resolveCommandByKeybinding = (options: ResolveCommandByKeybindingOptions): CommandId | undefined =>
  resolveKeybinding(REGISTERED_KEYBINDINGS, options, ({ command }) =>
    options.canExecuteCommand?.(command) === false ? undefined : command
  )

export const findKeybindingConflicts = ({
  command,
  preference,
  preferences,
  platform,
  rules = REGISTERED_KEYBINDINGS
}: FindKeybindingConflictsOptions): KeybindingConflict[] => {
  const commandRule = rules.find((rule) => rule.command === command)
  if (
    !commandRule ||
    !preference.enabled ||
    !preference.binding.length ||
    !isPlatformSupported(commandRule, platform)
  ) {
    return []
  }

  const candidateBinding = normalizeShortcutBinding(preference.binding)
  const candidateTriggers = getTriggerBindings(candidateBinding, commandRule.additionalBindings)
  const preferenceLookup = {
    ...preferences,
    [command]: {
      ...preference,
      binding: candidateBinding
    }
  }
  const conflicts: KeybindingConflict[] = []

  for (const rule of rules) {
    if (rule.command === command) {
      continue
    }
    // Scope never separates bindings: main-scope shortcuts consume the keys before the renderer
    // sees them (window-local `before-input-event` or OS-level `globalShortcut`), shadowing renderer commands.
    if (!platformsOverlap(commandRule.supportedPlatforms, rule.supportedPlatforms, platform)) {
      continue
    }
    if (!canContextExprsOverlap(commandRule.when, rule.when)) {
      continue
    }

    const conflictingPreference = resolveCommandShortcutPreference(
      rule.command,
      preferenceLookup[rule.command],
      platform
    )
    if (!conflictingPreference?.enabled || !conflictingPreference.binding.length) {
      continue
    }

    const conflictingTriggers = getTriggerBindings(
      normalizeShortcutBinding(conflictingPreference.binding),
      rule.additionalBindings
    )

    for (const candidate of candidateTriggers) {
      for (const conflicting of conflictingTriggers) {
        if (shortcutBindingMatches(candidate.binding, conflicting.binding)) {
          if (
            candidate.trigger === 'primary' &&
            conflicting.trigger === 'primary' &&
            (yieldsSharedDefaultTo(commandRule, rule, candidate.binding, platform) ||
              yieldsSharedDefaultTo(rule, commandRule, candidate.binding, platform))
          ) {
            continue
          }
          conflicts.push({
            command,
            conflictingCommand: rule.command,
            binding: candidate.binding,
            conflictingBinding: conflicting.binding,
            trigger: candidate.trigger,
            conflictingTrigger: conflicting.trigger
          })
        }
      }
    }
  }

  return conflicts
}
