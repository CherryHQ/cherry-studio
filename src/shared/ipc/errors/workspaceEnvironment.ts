export const WorkspaceEnvironmentErrorCode = {
  PROVISIONER_NOT_FOUND: 'WORKSPACE_ENVIRONMENT_PROVISIONER_NOT_FOUND',
  CANCELLED: 'WORKSPACE_ENVIRONMENT_CANCELLED',
  ROLLBACK_FAILED: 'WORKSPACE_ENVIRONMENT_ROLLBACK_FAILED',
  IN_USE: 'WORKSPACE_ENVIRONMENT_IN_USE',
  RELEASE_RISKS: 'WORKSPACE_ENVIRONMENT_RELEASE_RISKS'
} as const

export type WorkspaceEnvironmentErrorCodeValue =
  (typeof WorkspaceEnvironmentErrorCode)[keyof typeof WorkspaceEnvironmentErrorCode]
