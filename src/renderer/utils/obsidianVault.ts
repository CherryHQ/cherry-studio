import type { OutputFor } from '@shared/ipc/types'

export function getObsidianVaultOptions(vaults: OutputFor<'export.obsidian.get_vaults'>) {
  return vaults.map(({ id, name, path }) => {
    const duplicate = vaults.some((other) => other.id !== id && other.name === name)
    // A unique name remains portable when settings are restored on another device.
    return { id, name, label: duplicate ? path : name, preference: duplicate ? id : name }
  })
}

export type ObsidianVaultOption = ReturnType<typeof getObsidianVaultOptions>[number]

export function findPreferredObsidianVault(vaults: ObsidianVaultOption[], preference: string) {
  return vaults.find((vault) => vault.id === preference) ?? vaults.find((vault) => vault.name === preference)
}
