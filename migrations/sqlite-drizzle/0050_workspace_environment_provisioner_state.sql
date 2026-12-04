ALTER TABLE `agent_workspace_environment` ADD `provisioner_state_json` text;--> statement-breakpoint
UPDATE `agent_workspace_environment`
SET `provisioner_state_json` = (
	SELECT `value_json`
	FROM `plugin_entity_state`
	WHERE `plugin_entity_state`.`plugin_id` = `agent_workspace_environment`.`plugin_id`
		AND `plugin_entity_state`.`entity_type` = 'workspace_environment'
		AND `plugin_entity_state`.`entity_id` = `agent_workspace_environment`.`id`
		AND `plugin_entity_state`.`namespace` = 'agent.workspace.provisioner'
		AND `plugin_entity_state`.`key` = `agent_workspace_environment`.`provisioner_id`
	LIMIT 1
)
WHERE `provisioner_state_json` IS NULL AND `released_at` IS NULL;--> statement-breakpoint
DELETE FROM `plugin_entity_state`
WHERE `entity_type` = 'workspace_environment'
	AND `namespace` = 'agent.workspace.provisioner';
