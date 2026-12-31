import type { SurfaceContributionKind, SurfacePlacement } from '@cherrystudio/protocol/plugin/surfaces'

export interface PlacementPolicy {
  readonly placement: SurfacePlacement
  readonly allowedKinds: readonly SurfaceContributionKind[]
  readonly allowWorker: boolean
}

/** Single host-side authority for which surface kinds and named Workers each placement accepts. */
export const PLACEMENT_POLICIES = Object.freeze({
  'agent.session.badge': {
    placement: 'agent.session.badge',
    allowedKinds: ['badge'],
    allowWorker: false
  },
  'agent.overview': {
    placement: 'agent.overview',
    allowedKinds: ['section', 'row', 'canvas'],
    allowWorker: true
  },
  'agent.header': {
    placement: 'agent.header',
    allowedKinds: ['action', 'canvas'],
    allowWorker: true
  },
  'settings.section': {
    placement: 'settings.section',
    allowedKinds: ['section', 'canvas'],
    allowWorker: true
  }
} as const satisfies Record<SurfacePlacement, PlacementPolicy>)

export const SURFACE_PLACEMENTS = Object.freeze(Object.keys(PLACEMENT_POLICIES) as SurfacePlacement[])

export function isKindAllowedInPlacement(placement: SurfacePlacement, kind: SurfaceContributionKind): boolean {
  return (PLACEMENT_POLICIES[placement].allowedKinds as readonly SurfaceContributionKind[]).includes(kind)
}

export function isWorkerAllowedInPlacement(placement: SurfacePlacement): boolean {
  return PLACEMENT_POLICIES[placement].allowWorker
}
