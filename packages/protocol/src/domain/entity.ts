/**
 * Canonical cross-cutting entity kinds supported by host polymorphic features
 * (pinning, tagging, grouping, and plugin entity state).
 *
 * Zero-runtime single source of truth shared between `src/shared/data/types/entityType.ts`
 * and `@cherrystudio/plugin-sdk/server`.
 */
export type EntityType =
  | 'assistant'
  | 'topic'
  | 'model'
  | 'agent'
  | 'knowledge'
  | 'session'
  | 'workspace'
  | 'workspace_environment'
