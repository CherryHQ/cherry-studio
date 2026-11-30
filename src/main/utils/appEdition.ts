import type { AppEdition } from '@shared/types/appEdition'

let runtimeEdition: AppEdition | undefined

export function setRuntimeAppEdition(edition: AppEdition): void {
  runtimeEdition = edition
}

export function getAppEdition(): AppEdition {
  return runtimeEdition ?? 'global'
}

export function getPackageEdition(): AppEdition {
  return 'global'
}

export function getApplicationId(): string {
  return 'com.kangfenmao.CherryStudio'
}
