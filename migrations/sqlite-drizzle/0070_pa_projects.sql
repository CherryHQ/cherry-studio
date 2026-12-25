CREATE TABLE `assistant_project` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`managed` integer DEFAULT false NOT NULL,
	`operation_key` text,
	`created_name` text,
	`agent_id` text,
	`main_session_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `agent_workspace`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`agent_id`) REFERENCES `agent`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`main_session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "assistant_project_binding_check" CHECK(("assistant_project"."agent_id" IS NULL) = ("assistant_project"."main_session_id" IS NULL)),
	CONSTRAINT "assistant_project_state_check" CHECK("assistant_project"."state" IN ('active','paused','archived') AND "assistant_project"."revision" > 0),
	CONSTRAINT "assistant_project_managed_check" CHECK(("assistant_project"."managed" = 1 AND "assistant_project"."operation_key" IS NOT NULL AND "assistant_project"."created_name" IS NOT NULL)
      OR ("assistant_project"."managed" = 0 AND "assistant_project"."operation_key" IS NULL AND "assistant_project"."created_name" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_project_operationKey_unique` ON `assistant_project` (`operation_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_project_agentId_unique` ON `assistant_project` (`agent_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_project_mainSessionId_unique` ON `assistant_project` (`main_session_id`);