CREATE TABLE `agent_task_conversation` (
	`task_id` text NOT NULL,
	`session_id` text NOT NULL,
	`is_bound` integer DEFAULT false NOT NULL,
	`has_delivered` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`task_id`, `session_id`),
	FOREIGN KEY (`task_id`) REFERENCES `job_schedule`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agent_task_conversation_active_check" CHECK("agent_task_conversation"."is_bound" = 1 OR "agent_task_conversation"."has_delivered" = 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_conversation_bound_uq` ON `agent_task_conversation` (`task_id`) WHERE "agent_task_conversation"."is_bound" = 1;--> statement-breakpoint
CREATE INDEX `agent_task_conversation_session_idx` ON `agent_task_conversation` (`session_id`);--> statement-breakpoint
INSERT INTO `agent_task_conversation`(`task_id`, `session_id`, `is_bound`, `has_delivered`, `created_at`, `updated_at`) SELECT `task_id`, `id`, `is_task_reuse_target`, CASE WHEN `is_task_reuse_target` = 1 THEN 0 ELSE 1 END, `created_at`, `updated_at` FROM `agent_session` WHERE `type` = 'conversation' AND `task_id` IS NOT NULL;--> statement-breakpoint
INSERT INTO `agent_task_conversation`(`task_id`, `session_id`, `is_bound`, `has_delivered`, `created_at`, `updated_at`) SELECT `run`.`task_id`, `session`.`id`, 0, 1, min(`run`.`created_at`), max(`run`.`updated_at`) FROM `agent_task_run` `run` INNER JOIN `agent_session` `session` ON `session`.`id` IN (`run`.`report_session_id`, `run`.`run_session_id`) WHERE `session`.`type` = 'conversation' GROUP BY `run`.`task_id`, `session`.`id` ON CONFLICT(`task_id`, `session_id`) DO UPDATE SET `has_delivered` = 1, `updated_at` = max(`agent_task_conversation`.`updated_at`, excluded.`updated_at`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_agent_session` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_session_id` text,
	`type` text DEFAULT 'conversation' NOT NULL,
	`agent_id` text,
	`group_id` text,
	`model` text,
	`local_model` text,
	`name` text NOT NULL,
	`is_name_manually_edited` integer DEFAULT false NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`workspace_id` text NOT NULL,
	`environment_id` text,
	`task_id` text,
	`trace_id` text,
	`active_node_id` text,
	`last_pos` integer DEFAULT 0 NOT NULL,
	`order_key` text NOT NULL,
	`last_activity_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`owner_session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agent_id`) REFERENCES `agent`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`group_id`) REFERENCES `group`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`model`) REFERENCES `user_model`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`workspace_id`) REFERENCES `agent_workspace`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`environment_id`) REFERENCES `agent_workspace_environment`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`task_id`) REFERENCES `job_schedule`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "agent_session_task_run_check" CHECK("__new_agent_session"."task_id" IS NULL OR "__new_agent_session"."type" = 'background')
);
--> statement-breakpoint
INSERT INTO `__new_agent_session`("id", "owner_session_id", "type", "agent_id", "group_id", "model", "local_model", "name", "is_name_manually_edited", "description", "workspace_id", "environment_id", "task_id", "trace_id", "active_node_id", "last_pos", "order_key", "last_activity_at", "created_at", "updated_at", "deleted_at") SELECT "id", "owner_session_id", "type", "agent_id", "group_id", "model", "local_model", "name", "is_name_manually_edited", "description", "workspace_id", "environment_id", CASE WHEN "type" = 'background' THEN "task_id" END, "trace_id", "active_node_id", "last_pos", "order_key", "last_activity_at", "created_at", "updated_at", "deleted_at" FROM `agent_session`;--> statement-breakpoint
DROP TABLE `agent_session`;--> statement-breakpoint
ALTER TABLE `__new_agent_session` RENAME TO `agent_session`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `agent_session_order_key_idx` ON `agent_session` (`order_key`);--> statement-breakpoint
CREATE INDEX `agent_session_task_idx` ON `agent_session` (`task_id`);--> statement-breakpoint
CREATE INDEX `agent_session_owner_idx` ON `agent_session` (`owner_session_id`);--> statement-breakpoint
CREATE INDEX `agent_session_environment_idx` ON `agent_session` (`environment_id`);--> statement-breakpoint
CREATE INDEX `agent_session_workspace_idx` ON `agent_session` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `agent_session_last_activity_at_idx` ON `agent_session` (`last_activity_at`);--> statement-breakpoint
CREATE INDEX `agent_session_updated_at_idx` ON `agent_session` (`updated_at`);--> statement-breakpoint
CREATE INDEX `agent_session_group_id_idx` ON `agent_session` (`group_id`);