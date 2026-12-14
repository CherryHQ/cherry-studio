import type { AppEdition } from '@shared/types/appEdition'

export function getPackageEdition(): AppEdition {
  return typeof __APP_EDITION__ !== 'undefined' ? __APP_EDITION__ : 'global'
}

export function getApplicationId(): string {
  return 'com.kangfenmao.CherryStudio'
}
