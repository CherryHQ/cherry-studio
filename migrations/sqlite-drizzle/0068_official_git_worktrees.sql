UPDATE `agent_workspace_environment`
SET `plugin_id` = 'cherry.git'
WHERE `plugin_id` = 'builtin.vcs' AND `provisioner_id` = 'worktree'
  AND NOT EXISTS (SELECT 1 FROM `plugin` WHERE `id` = 'builtin.vcs' AND `source` <> 'builtin')
  AND NOT EXISTS (SELECT 1 FROM `plugin` WHERE `id` = 'cherry.git' AND `source` <> 'official');
