CREATE TABLE `agent_workspace_environment` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text,
	`name` text NOT NULL,
	`path` text NOT NULL,
	`plugin_id` text NOT NULL,
	`provisioner_id` text NOT NULL,
	`provisioner_state_json` text,
	`released_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `agent_workspace`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_workspace_environment_path_unique_idx` ON `agent_workspace_environment` (`path`);--> statement-breakpoint
CREATE INDEX `agent_workspace_environment_workspace_idx` ON `agent_workspace_environment` (`workspace_id`);--> statement-breakpoint
ALTER TABLE `agent_session` ADD `environment_id` text REFERENCES agent_workspace_environment(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `agent_session_environment_idx` ON `agent_session` (`environment_id`);